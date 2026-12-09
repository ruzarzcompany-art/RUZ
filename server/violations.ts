/**
 * مخالفات الموظفين الذكية — ثلاث مراحل:
 *   1) فحص ثانٍ للصورة بسؤال محدد قبل الإرسال؛ ما تنفيه الصورة لا يصل المدير.
 *   2) مدير المطعم يختار حكمه من أربعة خيارات ويكتب ملاحظته.
 *   3) المالك يرى حكم المدير ويختار. إن اتفقا اعتُمد. إن اختلفا يكتب النظام رأيه
 *      ونصيحته، والقرار النهائي للمالك. النظام لا يحسم.
 * هذا الملف منطق خالص واستدعاءا الذكاء الاصطناعي؛ الإرسال والحفظ في control.ts.
 */
import Anthropic from "@anthropic-ai/sdk";

export const VERDICTS = ["valid_warned", "valid_penalty", "not_violation", "analysis_error"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const VERDICT_LABELS: Record<Verdict, string> = {
  valid_warned: "مخالفة صحيحة — نُبّه الموظف",
  valid_penalty: "مخالفة صحيحة — إنذار أو خصم",
  not_violation: "ليست مخالفة (لها مبرر)",
  analysis_error: "خطأ في التحليل (الصورة لا تُظهر ذلك)",
};

export function asVerdict(value: unknown): Verdict | null {
  return VERDICTS.find((v) => v === value) ?? null;
}

/** هل يعدّها هذا الحكم مخالفة فعلية؟ */
export function isViolation(verdict: Verdict): boolean {
  return verdict === "valid_warned" || verdict === "valid_penalty";
}

/** الاتفاق على «هل هي مخالفة؟» — اختلاف نوع الإجراء (تنبيه/إنذار) لا يُعدّ خلافاً. */
export function verdictsAgree(manager: Verdict, owner: Verdict): boolean {
  return isViolation(manager) === isViolation(owner);
}

/** مهلة حسم المالك؛ بعدها يُعتمد حكم المدير مؤقتاً ويُذكر ذلك في التقرير. */
export const OWNER_DECISION_HOURS = 48;

export type Resolution = "" | "agreed" | "owner_decided" | "manager_default";

export interface CaseState {
  managerVerdict: string;
  ownerVerdict: string;
  resolution: string;
}

/** الحكم المعتمد للحالة، أو null إن لم تُحسم بعد. */
export function finalVerdict(state: CaseState): Verdict | null {
  if (!state.resolution) return null;
  return asVerdict(state.resolution === "manager_default" ? state.managerVerdict : state.ownerVerdict || state.managerVerdict);
}

/** حالة التنبيه بعد الحسم: تغذّي التعلّم (confirmed / dismissed). */
export function alertStatusFor(verdict: Verdict): "confirmed" | "dismissed" {
  return isViolation(verdict) ? "confirmed" : "dismissed";
}

/** وصف الحالة في ملف اليوم. */
export function caseSummary(state: CaseState): { state: "agreed" | "dispute" | "waiting_owner" | "waiting_manager" | "default"; text: string } {
  const manager = asVerdict(state.managerVerdict);
  const owner = asVerdict(state.ownerVerdict);
  if (state.resolution === "agreed" && owner) return { state: "agreed", text: `متفق عليه: ${VERDICT_LABELS[owner]}` };
  if (state.resolution === "owner_decided" && owner && manager) {
    return { state: "dispute", text: `اختلاف — حسمه المالك: ${VERDICT_LABELS[owner]} (رأي المدير: ${VERDICT_LABELS[manager]})` };
  }
  if (state.resolution === "manager_default" && manager) return { state: "default", text: `اعتُمد رأي المدير مؤقتاً بلا مراجعة المالك: ${VERDICT_LABELS[manager]}` };
  if (manager) return { state: "waiting_owner", text: `بانتظار حسمك — رأي المدير: ${VERDICT_LABELS[manager]}` };
  return { state: "waiting_manager", text: "بانتظار رأي المدير" };
}

/* ── الذكاء الاصطناعي ───────────────────────────────────────── */

/** السؤال المحدد لكل نوع مخالفة: ما الذي يجب أن يُرى في الصورة حتى تُعدّ صحيحة؟ */
export const CHECK_QUESTIONS: Record<string, string> = {
  staff_phone:
    "Is a restaurant STAFF member (uniform/apron, behind the counter or in the kitchen) clearly holding or looking at a mobile phone in their hand? A customer with a phone, a phone lying on a surface, a POS/payment terminal, an order tablet or a delivery-app device mounted at the counter do NOT count.",
  station_left:
    "Is the work station (cashier counter / kitchen line) clearly EMPTY of staff while customers or pending orders are visibly waiting at it? A staff member anywhere within the station area, or an empty station with nobody waiting, does NOT count.",
  staff_gathering:
    "Are three or more STAFF members clearly standing together idle and chatting, away from their work, while there is visible work or customers waiting? Staff working side by side on the same line, or handing over orders, do NOT count.",
  hygiene:
    "Is a clear hygiene/appearance violation visible on a STAFF member who is handling food: no hair cover, no gloves while touching ready food, or a visibly dirty work surface? If the person is not handling food, or the detail is too small/blurred to see, it does NOT count.",
};

export type CheckResult = { verdict: "yes" | "no" | "unsure"; note: string };

let anthropic: Anthropic | undefined;

function imageBlock(dataUrl: string) {
  const match = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(dataUrl);
  if (!match) throw new Error("صورة غير صالحة");
  return { type: "image" as const, source: { type: "base64" as const, media_type: match[1] as "image/jpeg", data: match[2] } };
}

/** الفحص الثاني: سؤال واحد محدد عن الصورة. «no» فقط حين تنفي الصورة المخالفة بوضوح. */
export async function secondLook(model: string, alertType: string, details: string, imageDataUrl: string): Promise<CheckResult> {
  const question = CHECK_QUESTIONS[alertType];
  if (!question) return { verdict: "unsure", note: "" };
  anthropic ??= new Anthropic();
  const message = await anthropic.messages.create({
    model,
    max_tokens: 300,
    tools: [
      {
        name: "violation_check",
        description: "Second-look check of a suspected staff violation in a restaurant CCTV frame.",
        input_schema: {
          type: "object",
          properties: {
            answer: { type: "string", enum: ["yes", "no", "unsure"] },
            note: { type: "string", description: "One short Arabic sentence: exactly what is visible that supports the answer." },
          },
          required: ["answer", "note"],
        },
      },
    ],
    tool_choice: { type: "tool", name: "violation_check" },
    messages: [
      {
        role: "user",
        content: [
          imageBlock(imageDataUrl),
          {
            type: "text",
            text: [
              "A first automatic pass flagged a possible staff violation in this restaurant CCTV frame. You are the careful second check; a wrong accusation against an employee is costly.",
              `First pass said: ${details.slice(0, 300) || "(no details)"}`,
              `Question: ${question}`,
              "Answer yes ONLY if it is clearly visible. Answer no if the frame clearly shows it is not a violation. Answer unsure if the image is too small, dark, blurred or ambiguous.",
              "Do not identify anyone. Call the violation_check tool.",
            ].join("\n"),
          },
        ],
      },
    ],
  });
  const block = message.content.find((item) => item.type === "tool_use");
  if (!block || block.type !== "tool_use") throw new Error("لم يُرجع النموذج نتيجة");
  const raw = block.input as { answer?: unknown; note?: unknown };
  const verdict = (["yes", "no", "unsure"] as const).find((v) => v === raw.answer) ?? "unsure";
  return { verdict, note: String(raw.note ?? "").trim().slice(0, 300) };
}

/** رأي النظام عند الاختلاف: استشاري للمالك، مبني على الصورة والملاحظتين. */
export async function disputeAdvice(input: {
  model: string;
  label: string;
  details: string;
  aiCheckNote: string;
  manager: Verdict;
  managerNote: string;
  owner: Verdict;
  ownerNote: string;
  imageDataUrl: string | null;
}): Promise<string> {
  anthropic ??= new Anthropic();
  const message = await anthropic.messages.create({
    model: input.model,
    max_tokens: 500,
    messages: [
      {
        role: "user",
        content: [
          ...(input.imageDataUrl ? [imageBlock(input.imageDataUrl)] : []),
          {
            type: "text" as const,
            text: [
              "أنت مستشار تشغيل لمالك مطعم. المالك ومدير المطعم اختلفا في الحكم على حالة رصدتها الكاميرا. القرار النهائي للمالك وحده؛ دورك رأي ونصيحة فقط.",
              `الحالة: ${input.label}`,
              `ما قاله التحليل الآلي: ${input.details.slice(0, 300) || "—"}`,
              input.aiCheckNote ? `الفحص الثاني للصورة: ${input.aiCheckNote}` : "",
              `حكم مدير المطعم: ${VERDICT_LABELS[input.manager]} — ملاحظته: ${input.managerNote.slice(0, 400) || "—"}`,
              `حكم المالك: ${VERDICT_LABELS[input.owner]} — ملاحظته: ${input.ownerNote.slice(0, 400) || "—"}`,
              "اكتب بالعربية ثلاثة أسطر قصيرة بلا تنسيق: (1) ما الذي يظهر في الصورة فعلاً وما الذي لا يمكن الجزم به. (2) أي الرأيين أقرب لما تُظهره الصورة ولماذا، وإن كان مبرر المدير مما لا تُظهره الصورة (إذن مسبق، استراحة) فقل إنه يحتاج تحققاً لا إن أحدهما مخطئ. (3) نصيحة عملية واحدة للمالك قبل أن يحسم.",
              "لا تسمِّ أي موظف ولا تتهم أحداً، ولا تخترع ما لا يُرى.",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
      },
    ],
  });
  const text = message.content
    .map((item) => (item.type === "text" ? item.text : ""))
    .join("")
    .trim();
  if (!text) throw new Error("رأي فارغ");
  return text.slice(0, 900);
}
