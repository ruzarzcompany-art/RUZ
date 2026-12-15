/**
 * استلام من مورد بتصوير الفاتورة.
 *
 *   1. المستلِم يصوّر الفاتورة ← `analyzeInvoice` يقرؤها بنموذج رؤية ويطابق كل
 *      سطر بصنف من مخزون «سِجل»، فتُحفظ «مسوّدة» بالأصناف جاهزة.
 *   2. المستلِم يعدّ البضاعة ويؤكّد كل بند (ويصحّح الواصل فعلاً إن اختلف)
 *      ← `submitReceipt` فتصير «بانتظار المشرف» ويصله تنبيه.
 *   3. ما إن تصل فاتورة الشراء من فوديكس بالرقم نفسه ← `linkReceipts` يطابقهما:
 *      إن تطابقا تماماً اعتُمد الاستلام آلياً وأُكّد استلام فوديكس بلا تدخّل،
 *      وإن وُجد خلل في الإدخال بقي معلّقاً ووصل الخلل لمدير المطعم.
 *   4. المشرف يعتمد أو يرفض يدوياً ما بقي معلّقاً ← `reviewReceipt`، والمعتمد
 *      يدوياً يبقى «بانتظار رفع المحاسب» حتى تصل فاتورته من فوديكس فيُربط بها.
 *
 * لا يُنشئ هذا الملف حركة مخزون: رصيد «سِجل» يأتي من مستندات فوديكس وحدها،
 * وإدخال الفاتورة المصوَّرة هنا أيضاً كان سيحسبها مرتين عند رفع المحاسب.
 */

import Anthropic from "@anthropic-ai/sdk";
import { and, desc, eq, gte, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { branches, employees, foodicsStockDocs, inventoryItems, supplierReceipts, surveillanceAlerts } from "../db/schema.js";
import { businessDateNow } from "./dayClose.js";
import { confirmStockDoc } from "./foodicsInventory.js";
import { createAlert } from "./routes/surveillance.js";
import { savePhoto } from "./routes/purchases.js";
import { round2 } from "./validate.js";
import { VISION_MODEL } from "./vision.js";

type BranchRow = typeof branches.$inferSelect;
type ReceiptRow = typeof supplierReceipts.$inferSelect;

/** نموذج قراءة الفواتير — يمكن رفعه لنموذج أدق من متغيّر البيئة دون تعديل الكود. */
const INVOICE_MODEL = process.env.INVOICE_VISION_MODEL?.trim() || VISION_MODEL;
/** أقصى عدد بنود في فاتورة واحدة. */
export const MAX_LINES = 60;
/** أقصى عدد فواتير يصوّرها الموظف الواحد في اليوم — يحمي رصيد التحليل. */
export const DAILY_ANALYZE_LIMIT = 25;

const round3 = (value: number) => Math.round((Number.isFinite(value) ? value : 0) * 1000) / 1000;

export const STATUS_LABELS: Record<string, string> = {
  draft: "صُوّرت ولم تُؤكَّد",
  pending: "بانتظار اعتماد المشرف",
  approved: "معتمد",
  rejected: "مرفوض",
};

export interface ReceiptLine {
  /** اسم الصنف كما هو مكتوب في الفاتورة */
  name: string;
  /** صنف «سِجل» المطابق — null إن لم يُعرف */
  itemId: number | null;
  itemName: string;
  unit: string;
  /** الكمية المكتوبة في الفاتورة */
  invoiceQty: number;
  /** الواصل فعلاً بعد العدّ */
  actualQty: number;
  unitPrice: number;
  lineTotal: number;
  /**
   * عدد الحبات داخل الوحدة المكتوبة في الفاتورة (كرتون فيه 12 حبة = 12).
   * 0 أو 1 = الوحدة مفردة. الكمية والتكلفة تبقيان بوحدة الفاتورة.
   */
  packSize?: number;
  /** أكّد المستلِم هذا البند بعد عدّه */
  confirmed: boolean;
  /** ثقة القراءة: high | medium | low */
  confidence: string;
}

export function parseLines(raw: string): ReceiptLine[] {
  try {
    const parsed: unknown = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? (parsed as ReceiptLine[]) : [];
  } catch {
    return [];
  }
}

/** رقم الفاتورة موحَّداً للمقارنة: بلا مسافات ولا رموز ولا أصفار بادئة (INV-00123 = inv 123). */
export function normalizeInvoiceNumber(value: string): string {
  const latin = value.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
  return latin
    .replace(/[^0-9a-z\u0600-\u06ff]/gi, "")
    .toLowerCase()
    .replace(/\d+/g, (digits) => digits.replace(/^0+(?=\d)/, ""));
}

/**
 * هل الرقمان لفاتورة واحدة؟ التطابق التام بعد التوحيد، أو تطابق الأرقام حين
 * يكتب أحد الطرفين الرقم بلا بادئته الحرفية (الفاتورة INV-123 والمحاسب كتب 123).
 */
export function sameInvoiceNumber(a: string, b: string): "exact" | "digits" | null {
  const na = normalizeInvoiceNumber(a);
  const nb = normalizeInvoiceNumber(b);
  if (!na || !nb) return null;
  if (na === nb) return "exact";
  const digits = (text: string) => text.replace(/\D/g, "");
  const letters = (text: string) => text.replace(/\d/g, "");
  const da = digits(na);
  if (da.length >= 3 && da === digits(nb) && (letters(na) === "" || letters(nb) === "")) return "digits";
  return null;
}

/* ── قراءة الفاتورة بالنموذج ───────────────────────────────────── */

export interface InvoiceReading {
  readable: boolean;
  note: string;
  supplier: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  total: number;
  lines: ReceiptLine[];
}

let anthropic: Anthropic | undefined;

async function activeItems() {
  const db = getDb();
  return db
    .select({ id: inventoryItems.id, name: inventoryItems.name, unit: inventoryItems.unit, unitCost: inventoryItems.unitCost })
    .from(inventoryItems)
    .where(eq(inventoryItems.isActive, true))
    .orderBy(inventoryItems.name);
}

/** أصناف المخزون لقائمة الاختيار في الشاشة (لتصحيح مطابقة سطر أو إضافة بند). */
export async function receiptItems() {
  return (await activeItems()).map((item) => ({ id: item.id, name: item.name, unit: item.unit }));
}

export async function analyzeInvoice(image: Buffer, contentType: string): Promise<InvoiceReading> {
  anthropic ??= new Anthropic();
  const items = await activeItems();
  const byId = new Map(items.map((item) => [item.id, item]));
  const catalog = items.map((item) => `${item.id}\t${item.name}\t${item.unit}`).join("\n");

  const message = await anthropic.messages.create({
    model: INVOICE_MODEL,
    max_tokens: 4000,
    tools: [
      {
        name: "report_invoice",
        description: "Report the contents of one supplier invoice photo.",
        input_schema: {
          type: "object",
          properties: {
            readable: { type: "boolean", description: "false if the photo is not a readable invoice / delivery note" },
            note: { type: "string", description: "short Arabic note about anything unclear" },
            supplier: { type: "string" },
            invoiceNumber: { type: "string" },
            invoiceDate: { type: "string", description: "YYYY-MM-DD (Gregorian) or empty" },
            total: { type: "number", description: "grand total payable including VAT, 0 if not visible" },
            lines: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string", description: "item name exactly as written on the invoice" },
                  itemId: { type: ["integer", "null"], description: "id of the matching inventory item, or null" },
                  quantity: { type: "number" },
                  unit: { type: "string", description: "the unit the quantity is counted in, as written (carton, box, kg, piece...)" },
                  packSize: {
                    type: "number",
                    description: "pieces inside ONE unit when the unit is a carton/box/pack/shrink (e.g. '12×1L', '24 حبة', 'كرتون 12' → 12). 0 if not written on the invoice.",
                  },
                  unitPrice: { type: "number" },
                  lineTotal: { type: "number" },
                  confidence: { type: "string", enum: ["high", "medium", "low"] },
                },
                required: ["name", "quantity", "confidence"],
              },
            },
          },
          required: ["readable", "lines"],
        },
      },
    ],
    tool_choice: { type: "tool", name: "report_invoice" },
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: contentType as "image/jpeg", data: image.toString("base64") },
          },
          {
            type: "text",
            text: [
              "This is a photo of a supplier invoice or delivery note received by a restaurant in Saudi Arabia (Arabic and/or English, printed or handwritten).",
              "Read it and call report_invoice.",
              "",
              "Rules:",
              "- One entry per item line, in the order written. Do not include totals, VAT, discount or delivery rows as lines.",
              "- quantity is the delivered quantity written on the invoice, in the unit written on it. Convert Arabic-Indic digits to Western digits.",
              "- quantity counts the unit written on the invoice (4 cartons → quantity 4, unit كرتون). Do NOT multiply it by the pack contents; report the pieces per carton/box/pack in packSize only when the invoice shows it (in the item name, size or packing column), otherwise 0.",
              "- unitPrice is the price of one such unit (one carton), and lineTotal is quantity × unitPrice before VAT.",
              "- Never invent a line or a number. If a value is unreadable use 0 and set confidence to low.",
              "- invoiceDate must be Gregorian YYYY-MM-DD; convert a Hijri date only if you are sure, otherwise leave it empty.",
              "- itemId: choose the id of the inventory item below that is clearly the same product (same thing, even if the wording or language differs). If no item clearly matches, use null. Do not force a match.",
              "",
              "Inventory items (id<TAB>name<TAB>unit):",
              catalog || "(none)",
            ].join("\n"),
          },
        ],
      },
    ],
  });

  const block = message.content.find((item) => item.type === "tool_use");
  if (!block || block.type !== "tool_use") throw new Error("لم يُرجع نموذج القراءة نتيجة");
  const raw = block.input as Record<string, unknown>;
  const text = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);
  const amount = (value: unknown) => {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 && num < 10_000_000 ? num : 0;
  };
  const date = text(raw.invoiceDate, 10);
  const levels = ["high", "medium", "low"];

  const lines: ReceiptLine[] = (Array.isArray(raw.lines) ? raw.lines : []).slice(0, MAX_LINES).map((entry) => {
    const line = (entry ?? {}) as Record<string, unknown>;
    const item = byId.get(Number(line.itemId));
    const quantity = round3(amount(line.quantity));
    const unitPrice = round2(amount(line.unitPrice));
    const pack = Math.round(amount(line.packSize));
    return {
      name: text(line.name, 200) || item?.name || "صنف غير مقروء",
      itemId: item?.id ?? null,
      itemName: item?.name ?? "",
      unit: text(line.unit, 40) || item?.unit || "",
      invoiceQty: quantity,
      actualQty: quantity,
      unitPrice,
      lineTotal: round2(amount(line.lineTotal) || quantity * unitPrice),
      packSize: pack > 1 && pack <= 10_000 ? pack : 0,
      confirmed: false,
      confidence: levels.includes(String(line.confidence)) ? String(line.confidence) : "low",
    };
  });

  return {
    readable: raw.readable !== false && lines.length > 0,
    note: text(raw.note, 300),
    supplier: text(raw.supplier, 160),
    invoiceNumber: text(raw.invoiceNumber, 80),
    invoiceDate: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
    total: round2(amount(raw.total)),
    lines,
  };
}

/* ── المسوّدة: الصورة + القراءة ─────────────────────────────────── */

export async function analyzedToday(employeeId: number): Promise<number> {
  const db = getDb();
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(supplierReceipts)
    .where(and(eq(supplierReceipts.receivedByEmployeeId, employeeId), gte(supplierReceipts.createdAt, new Date(Date.now() - 86_400_000))));
  return row?.count ?? 0;
}

export async function createDraft(input: {
  branch: BranchRow;
  employeeId: number;
  source: string;
  verifyMethod: string;
  photo: { data: Buffer; contentType: string };
}) {
  const db = getDb();
  const today = businessDateNow(input.branch.timezone);

  let reading: InvoiceReading | null = null;
  let aiNote = "";
  try {
    reading = await analyzeInvoice(input.photo.data, input.photo.contentType);
    aiNote = reading.note;
  } catch (error) {
    console.error("[supplier-receipt] قراءة الفاتورة:", (error as Error).message);
    aiNote = "تعذّرت القراءة الآلية للفاتورة — أضف الأصناف يدوياً.";
  }

  // تاريخ مستقبلي أو قديم جداً = خطأ قراءة فيُهمل
  const invoiceDate = reading?.invoiceDate && reading.invoiceDate <= today && reading.invoiceDate >= `${Number(today.slice(0, 4)) - 1}${today.slice(4)}` ? reading.invoiceDate : null;

  const [draft] = await db
    .insert(supplierReceipts)
    .values({
      branchId: input.branch.id,
      businessDate: today,
      source: input.source,
      verifyMethod: input.verifyMethod,
      status: "draft",
      supplier: reading?.supplier ?? "",
      invoiceNumber: reading?.invoiceNumber ?? "",
      invoiceDate,
      invoiceTotal: reading?.total ?? 0,
      linesJson: JSON.stringify(reading?.lines ?? []),
      aiNote,
      receivedByEmployeeId: input.employeeId,
    })
    .returning();
  if (!draft) return null;

  let photoKey = "";
  try {
    photoKey = `supplier-receipt-${draft.id}-${Date.now()}`;
    await savePhoto(photoKey, input.photo.data, input.photo.contentType);
    await db.update(supplierReceipts).set({ photoKey }).where(eq(supplierReceipts.id, draft.id));
  } catch (error) {
    console.error("[supplier-receipt] حفظ الصورة:", (error as Error).message);
    photoKey = "";
  }

  return { draft: { ...draft, photoKey }, readable: reading?.readable ?? false, aiNote };
}

/* ── تأكيد المستلِم ─────────────────────────────────────────────── */

export interface SubmitInput {
  id: number;
  employeeId: number;
  supplier: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  invoiceTotal: number;
  notes: string;
  lines: ReceiptLine[];
}

export async function submitReceipt(input: SubmitInput) {
  const db = getDb();
  const [draft] = await db.select().from(supplierReceipts).where(eq(supplierReceipts.id, input.id));
  if (!draft) return { error: "الاستلام غير موجود", status: 404 };
  if (draft.receivedByEmployeeId !== input.employeeId) return { error: "هذا الاستلام صوّره موظف آخر", status: 403 };
  if (draft.status !== "draft") return { error: "أُرسل هذا الاستلام مسبقاً", status: 409 };

  // الفاتورة تُستلم مرة واحدة في الفرع
  const wanted = normalizeInvoiceNumber(input.invoiceNumber);
  if (wanted) {
    const others = await db
      .select({ id: supplierReceipts.id, invoiceNumber: supplierReceipts.invoiceNumber, businessDate: supplierReceipts.businessDate, supplier: supplierReceipts.supplier })
      .from(supplierReceipts)
      .where(and(eq(supplierReceipts.branchId, draft.branchId), inArray(supplierReceipts.status, ["pending", "approved"]), ne(supplierReceipts.id, draft.id)));
    const duplicate = others.find(
      (other) => normalizeInvoiceNumber(other.invoiceNumber) === wanted && (!other.supplier || !input.supplier || other.supplier === input.supplier),
    );
    if (duplicate) {
      return { error: `الفاتورة رقم ${input.invoiceNumber} مستلَمة مسبقاً بتاريخ ${duplicate.businessDate} — تُستلم مرة واحدة.`, status: 409 };
    }
  }

  const diffs = input.lines.filter((line) => line.actualQty !== line.invoiceQty);
  const [saved] = await db
    .update(supplierReceipts)
    .set({
      status: "pending",
      supplier: input.supplier,
      invoiceNumber: input.invoiceNumber,
      invoiceDate: input.invoiceDate,
      invoiceTotal: input.invoiceTotal,
      notes: input.notes,
      linesJson: JSON.stringify(input.lines),
      diffCount: diffs.length,
      submittedAt: new Date(),
    })
    .where(and(eq(supplierReceipts.id, draft.id), eq(supplierReceipts.status, "draft")))
    .returning();
  if (!saved) return { error: "أُرسل هذا الاستلام مسبقاً", status: 409 };

  // فاتورة رفعها المحاسب في فوديكس قبل الاستلام: تُطابَق فوراً — المطابق يُعتمد آلياً
  // والخلل يصل مدير المطعم، فلا حاجة لتنبيه «بانتظار الاعتماد» في الحالتين
  await linkReceipts(saved.branchId).catch((error) => console.error("[supplier-receipt] مطابقة فوديكس:", error));
  const [fresh] = await db.select().from(supplierReceipts).where(eq(supplierReceipts.id, saved.id));
  if (fresh && fresh.status === "approved") return { receipt: fresh, diffs: diffs.length, autoApproved: true };
  const [flagged] = await db
    .select({ id: surveillanceAlerts.id })
    .from(surveillanceAlerts)
    .where(and(eq(surveillanceAlerts.branchId, saved.branchId), eq(surveillanceAlerts.sourceRef, `supplier-receipt-match:${saved.id}`)));
  if (flagged) return { receipt: saved, diffs: diffs.length, autoApproved: false };

  const [receiver] = await db.select({ name: employees.fullName }).from(employees).where(eq(employees.id, input.employeeId));
  const diffText = diffs.length
    ? ` فروق عن الفاتورة: ${diffs.map((line) => `${line.itemName || line.name}: الفاتورة ${line.invoiceQty} — الواصل ${line.actualQty}`).join("، ")}.`
    : " الكميات مطابقة للفاتورة.";
  await createAlert({
    branchId: saved.branchId,
    alertType: "receipt_pending_approval",
    occurredAt: new Date(),
    location: "المستودع",
    employeeIds: [input.employeeId],
    confidence: "high",
    details:
      `استلام من مورد رقم ${saved.id}: ${saved.supplier || "مورد غير مسمّى"}${saved.invoiceNumber ? ` — فاتورة ${saved.invoiceNumber}` : ""}` +
      `${saved.invoiceTotal ? ` بقيمة ${saved.invoiceTotal} ريال` : ""}، ${input.lines.length} صنف، استلمه ${receiver?.name ?? "موظف"}.${diffText} بانتظار اعتمادك.`,
    source: "auto",
    sourceRef: `supplier-receipt:${saved.id}`,
    customerText: true,
  }).catch((error) => console.error("[supplier-receipt] تنبيه المشرف:", error));

  return { receipt: saved, diffs: diffs.length, autoApproved: false };
}

/* ── اعتماد المشرف ─────────────────────────────────────────────── */

export async function reviewReceipt(input: { id: number; reviewerId: number; decision: "approve" | "reject"; note: string }) {
  const db = getDb();
  const [before] = await db.select().from(supplierReceipts).where(eq(supplierReceipts.id, input.id));
  if (!before) return { error: "الاستلام غير موجود", status: 404 };
  if (before.status !== "pending") return { error: "هذا الاستلام ليس بانتظار الاعتماد", status: 409 };

  const [saved] = await db
    .update(supplierReceipts)
    .set({
      status: input.decision === "approve" ? "approved" : "rejected",
      reviewedByEmployeeId: input.reviewerId,
      reviewedAt: new Date(),
      reviewNote: input.note,
    })
    .where(and(eq(supplierReceipts.id, before.id), eq(supplierReceipts.status, "pending")))
    .returning();
  if (!saved) return { error: "هذا الاستلام ليس بانتظار الاعتماد", status: 409 };

  let linked = 0;
  if (saved.status === "approved") {
    linked = await linkReceipts(saved.branchId).catch((error) => {
      console.error("[supplier-receipt] ربط فوديكس:", error);
      return 0;
    });
  }
  const [fresh] = await db.select().from(supplierReceipts).where(eq(supplierReceipts.id, saved.id));
  return { receipt: fresh ?? saved, linked: linked > 0 && Boolean(fresh?.foodicsDocId) };
}

/* ── الربط مع فاتورة فوديكس بعد رفع المحاسب ─────────────────────── */

/** ملاحظة الاعتماد الآلي حين يطابق الاستلام المصوَّر فاتورة فوديكس. */
export const AUTO_APPROVE_NOTE = "اعتماد آلي: مطابق لفاتورة فوديكس";

interface DocLine {
  name: string;
  sku: string;
  unit: string;
  ordered: number;
  received: number;
}

/** مقارنة استلام مصوَّر بمستند الشراء في فوديكس: كل صنف مقابل سطره، والعكس، والإجمالي. */
export function compareReceiptWithDoc(
  lines: ReceiptLine[],
  invoiceTotal: number,
  docLines: DocLine[],
  docTotal: number,
  codes: Map<number, string>,
) {
  const used = new Set<DocLine>();
  /** فروق الكمية بين الواصل فعلاً وما أُدخل في فوديكس */
  const diffs: Array<{ sku: string; name: string; actual: number }> = [];
  const diffNotes: string[] = [];
  /** خلل غير الكمية: صنف ناقص من أحد الطرفين، أو فرق الإجمالي */
  const issues: string[] = [];
  for (const line of lines) {
    const label = line.itemName || line.name;
    const code = line.itemId ? codes.get(line.itemId) ?? "" : "";
    const match = docLines.find((d) => !used.has(d) && ((code && d.sku === code) || d.name === line.itemName || d.name === line.name));
    if (!match) {
      if (line.actualQty > 0) issues.push(`${label}: استُلم ${line.actualQty} ${line.unit} وليس في فاتورة فوديكس`);
      continue;
    }
    used.add(match);
    const expected = match.received || match.ordered;
    if (round3(line.actualQty) === round3(expected)) continue;
    // الفاتورة بالكرتون وفوديكس بالحبة (4 كرتون × 12 = 48 حبة): مطابق
    const pack = Number(line.packSize) || 0;
    if (pack > 1 && round3(line.actualQty * pack) === round3(expected)) continue;
    diffs.push({ sku: match.sku, name: match.name, actual: line.actualQty });
    diffNotes.push(`${match.name}: فوديكس ${expected} ${match.unit} — الواصل فعلاً ${line.actualQty}`);
  }
  for (const d of docLines) {
    const quantity = d.received || d.ordered;
    if (!used.has(d) && quantity > 0) issues.push(`${d.name}: في فوديكس ${quantity} ${d.unit} ولم يُسجَّل في الاستلام`);
  }
  // فرق الإجمالي — ما لم يفسّره احتساب ضريبة القيمة المضافة (15٪) في أحد الطرفين
  if (invoiceTotal > 0 && docTotal > 0) {
    const ratio = docTotal / invoiceTotal;
    const near = (target: number) => Math.abs(ratio - target) <= 0.03;
    if (Math.abs(docTotal - invoiceTotal) > 2 && !near(1) && !near(1.15) && !near(1 / 1.15)) {
      issues.push(`الإجمالي: الفاتورة المصوَّرة ${invoiceTotal} ريال — فوديكس ${docTotal} ريال`);
    }
  }
  return { diffs, diffNotes, issues, clean: diffs.length === 0 && issues.length === 0 };
}

/**
 * يطابق كل استلام مصوَّر لم يُربط بعد بمستند الشراء في فوديكس الذي يحمل رقم
 * الفاتورة نفسه. يُستدعى عند الإرسال والاعتماد وبعد كل مزامنة.
 *
 * - استلام بانتظار المشرف وطابق فوديكس تماماً (وبلا فرق عن الفاتورة): يُعتمد آلياً
 *   ويُؤكَّد استلام فوديكس — لا حاجة لاعتماد يدوي.
 * - استلام بانتظار المشرف وفيه خلل: يبقى معلّقاً ويصل الخلل لمدير المطعم (مرة واحدة)،
 *   وإن صحّح المحاسب الإدخال في فوديكس اعتُمد آلياً في المزامنة التالية.
 * - استلام اعتمده المشرف يدوياً: يُربط ويُؤكَّد بما عدّه المستلِم، والخلل يصل مدير المطعم.
 */
export async function linkReceipts(branchId: number): Promise<number> {
  const db = getDb();
  const open = await db
    .select()
    .from(supplierReceipts)
    .where(and(eq(supplierReceipts.branchId, branchId), inArray(supplierReceipts.status, ["approved", "pending"]), isNull(supplierReceipts.foodicsDocId), ne(supplierReceipts.invoiceNumber, "")))
    .orderBy(desc(supplierReceipts.id))
    .limit(60);
  if (!open.length) return 0;

  const oldest = open.reduce((min, r) => (r.businessDate < min ? r.businessDate : min), open[0].businessDate);
  const since = new Date(new Date(`${oldest}T12:00:00Z`).getTime() - 10 * 86_400_000).toISOString().slice(0, 10);
  const docs = await db
    .select()
    .from(foodicsStockDocs)
    .where(and(eq(foodicsStockDocs.branchId, branchId), eq(foodicsStockDocs.kind, "purchase"), ne(foodicsStockDocs.invoiceNumber, ""), ne(foodicsStockDocs.state, "cancelled"), gte(foodicsStockDocs.businessDate, since)));
  if (!docs.length) return 0;

  const taken = new Set(
    (
      await db
        .select({ docId: supplierReceipts.foodicsDocId })
        .from(supplierReceipts)
        .where(and(eq(supplierReceipts.branchId, branchId), sql`${supplierReceipts.foodicsDocId} is not null`))
    ).map((row) => row.docId),
  );
  const itemIds = [...new Set(open.flatMap((r) => parseLines(r.linesJson).map((l) => l.itemId)).filter((id): id is number => Boolean(id)))];
  const codes = itemIds.length
    ? new Map((await db.select({ id: inventoryItems.id, code: inventoryItems.code }).from(inventoryItems).where(inArray(inventoryItems.id, itemIds))).map((i) => [i.id, i.code]))
    : new Map<number, string>();

  let linked = 0;
  for (const receipt of open) {
    // الأقرب إجمالاً بين المستندات التي تحمل الرقم نفسه. التطابق بالأرقام وحدها
    // (المحاسب كتب الرقم بلا بادئته الحرفية) يُقبل إن تقارب التاريخان أو الإجماليان
    const receiptDate = receipt.invoiceDate ?? receipt.businessDate;
    const nearDate = (date: string | null) => date !== null && Math.abs(new Date(`${date}T12:00:00Z`).getTime() - new Date(`${receiptDate}T12:00:00Z`).getTime()) <= 3 * 86_400_000;
    const closeTotals = (total: number) =>
      receipt.invoiceTotal > 0 && total > 0 && [1, 1.15, 1 / 1.15].some((target) => Math.abs(total / receipt.invoiceTotal - target) <= 0.03);
    const doc = docs
      .filter((d) => {
        if (taken.has(d.id)) return false;
        const match = sameInvoiceNumber(d.invoiceNumber, receipt.invoiceNumber);
        return match === "exact" || (match === "digits" && (nearDate(d.invoiceDate ?? d.businessDate) || closeTotals(d.total)));
      })
      .sort((x, y) => Math.abs(x.total - receipt.invoiceTotal) - Math.abs(y.total - receipt.invoiceTotal))[0];
    if (!doc) continue;
    taken.add(doc.id);

    const docLines = JSON.parse(doc.itemsJson || "[]") as DocLine[];
    const result = compareReceiptWithDoc(parseLines(receipt.linesJson), receipt.invoiceTotal, docLines, doc.total, codes);
    const awaiting = doc.confirmStatus === "awaiting" && Boolean(receipt.receivedByEmployeeId);
    const docLabel = `فاتورة فوديكس رقم ${doc.reference}${doc.party ? ` (${doc.party})` : ""}${doc.enteredBy ? ` — أدخلها ${doc.enteredBy}` : ""}`;
    const mismatchAlert = (problems: string[], tail: string) =>
      createAlert({
        branchId,
        alertType: "receipt_mismatch",
        occurredAt: new Date(),
        location: "المستودع",
        employeeIds: receipt.receivedByEmployeeId ? [receipt.receivedByEmployeeId] : [],
        confidence: "high",
        details: (`مطابقة ${docLabel} مع استلام المورد المصوَّر رقم ${receipt.id} (فاتورة ${receipt.invoiceNumber}): ${problems.join("، ")}.`.slice(0, 1500) + tail).slice(0, 1900),
        source: "auto",
        sourceRef: `supplier-receipt-match:${receipt.id}`,
      }).catch((error) => console.error("[supplier-receipt] تنبيه المطابقة:", error));

    if (receipt.status === "pending") {
      // خلل في الإدخال (أو فرق بين الواصل والفاتورة): يبقى معلّقاً ويُرسل لمدير المطعم
      if (!result.clean || receipt.diffCount > 0) {
        const problems = [...result.diffNotes, ...result.issues];
        if (!problems.length) problems.push(`الواصل فعلاً يختلف عن الفاتورة المصوَّرة في ${receipt.diffCount} بند`);
        await mismatchAlert(problems, " الاستلام بانتظار اعتمادك: صحّح الإدخال في فوديكس (يُعتمد آلياً عند التطابق) أو اعتمد/ارفض من المخزون ← «استلام المورد».");
        continue;
      }
      // مطابق تماماً: اعتماد آلي
      const [approved] = await db
        .update(supplierReceipts)
        .set({
          status: "approved",
          reviewedAt: new Date(),
          reviewNote: `${AUTO_APPROVE_NOTE} رقم ${doc.reference}`,
          foodicsDocId: doc.id,
          foodicsLinkedAt: new Date(),
        })
        .where(and(eq(supplierReceipts.id, receipt.id), eq(supplierReceipts.status, "pending"), isNull(supplierReceipts.foodicsDocId)))
        .returning({ id: supplierReceipts.id });
      if (!approved) continue;
      linked++;
      await db
        .update(surveillanceAlerts)
        .set({ status: "dismissed", reviewNote: "أُغلق آلياً: الاستلام طابق فاتورة فوديكس واعتُمد", reviewedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(surveillanceAlerts.branchId, branchId),
            inArray(surveillanceAlerts.sourceRef, [`supplier-receipt:${receipt.id}`, `supplier-receipt-match:${receipt.id}`]),
            inArray(surveillanceAlerts.status, ["open", "needs_review"]),
          ),
        )
        .catch((error) => console.error("[supplier-receipt] إغلاق تنبيه الاعتماد:", error));
    } else {
      await db.update(supplierReceipts).set({ foodicsDocId: doc.id, foodicsLinkedAt: new Date() }).where(eq(supplierReceipts.id, receipt.id));
      linked++;
    }

    // استلام فوديكس ما زال ينتظر التأكيد: يُؤكَّد بما عدّه المستلِم فعلاً (وفرق الكمية يُبلَّغ منه)
    if (awaiting) {
      await confirmStockDoc({
        docId: doc.id,
        employeeId: receipt.receivedByEmployeeId!,
        branchId,
        canManage: false,
        diffs: result.diffs,
        note: `من استلام المورد المصوَّر رقم ${receipt.id}`,
      }).catch((error) => console.error("[supplier-receipt] تأكيد استلام فوديكس:", error));
    }

    // فرق الكمية يبلّغه تأكيد استلام فوديكس نفسه؛ هنا فقط إن كان المستند مؤكَّداً من قبل
    const problems = [...(awaiting ? [] : result.diffNotes), ...result.issues];
    if (problems.length) await mismatchAlert(problems, "");
  }
  return linked;
}

/* ── القراءة للشاشات ───────────────────────────────────────────── */

export function receiptView(r: ReceiptRow, names: Map<number, string>, docs: Map<number, { reference: string }>) {
  const doc = r.foodicsDocId ? docs.get(r.foodicsDocId) : undefined;
  const upload =
    r.status !== "approved" ? "" : r.foodicsDocId ? `مرفوعة في فوديكس${doc ? ` (${doc.reference})` : ""}` : "بانتظار رفع المحاسب في فوديكس";
  return {
    id: r.id,
    branchId: r.branchId,
    businessDate: r.businessDate,
    source: r.source,
    verifyMethod: r.verifyMethod,
    status: r.status,
    statusLabel: STATUS_LABELS[r.status] ?? r.status,
    supplier: r.supplier,
    invoiceNumber: r.invoiceNumber,
    invoiceDate: r.invoiceDate,
    invoiceTotal: r.invoiceTotal,
    lines: parseLines(r.linesJson),
    diffCount: r.diffCount,
    hasPhoto: r.photoKey !== "",
    aiNote: r.aiNote,
    notes: r.notes,
    receivedBy: r.receivedByEmployeeId ? names.get(r.receivedByEmployeeId) ?? "" : "",
    submittedAt: r.submittedAt,
    reviewedBy: r.reviewedByEmployeeId ? names.get(r.reviewedByEmployeeId) ?? "" : "",
    reviewedAt: r.reviewedAt,
    reviewNote: r.reviewNote,
    uploaded: Boolean(r.foodicsDocId),
    uploadLabel: upload,
    createdAt: r.createdAt,
  };
}

async function decorate(rows: ReceiptRow[]) {
  const db = getDb();
  const employeeIds = [...new Set(rows.flatMap((r) => [r.receivedByEmployeeId, r.reviewedByEmployeeId]).filter((id): id is number => Boolean(id)))];
  const docIds = [...new Set(rows.map((r) => r.foodicsDocId).filter((id): id is number => Boolean(id)))];
  const names = employeeIds.length
    ? new Map((await db.select({ id: employees.id, name: employees.fullName }).from(employees).where(inArray(employees.id, employeeIds))).map((e) => [e.id, e.name]))
    : new Map<number, string>();
  const docs = docIds.length
    ? new Map((await db.select({ id: foodicsStockDocs.id, reference: foodicsStockDocs.reference }).from(foodicsStockDocs).where(inArray(foodicsStockDocs.id, docIds))).map((d) => [d.id, { reference: d.reference }]))
    : new Map<number, { reference: string }>();
  return rows.map((r) => receiptView(r, names, docs));
}

export async function viewOf(row: ReceiptRow) {
  return (await decorate([row]))[0];
}

/** استلاماتي في آخر 3 أيام (بلا المسوّدات المتروكة). */
export async function myReceipts(employeeId: number) {
  const db = getDb();
  const rows = await db
    .select()
    .from(supplierReceipts)
    .where(and(eq(supplierReceipts.receivedByEmployeeId, employeeId), ne(supplierReceipts.status, "draft"), gte(supplierReceipts.createdAt, new Date(Date.now() - 3 * 86_400_000))))
    .orderBy(desc(supplierReceipts.id))
    .limit(20);
  return decorate(rows);
}

export async function receiptsReport(branch: BranchRow, from: string, to: string, status: string) {
  const db = getDb();
  const conds = [eq(supplierReceipts.branchId, branch.id), gte(supplierReceipts.businessDate, from), lte(supplierReceipts.businessDate, to), ne(supplierReceipts.status, "draft")];
  if (["pending", "approved", "rejected"].includes(status)) conds.push(eq(supplierReceipts.status, status));
  const rows = await db.select().from(supplierReceipts).where(and(...conds)).orderBy(desc(supplierReceipts.id)).limit(300);
  const receipts = await decorate(rows);
  // «بانتظار الرفع» فلتر مشتقّ: معتمد ولم تصل فاتورته من فوديكس
  const list = status === "awaiting_upload" ? receipts.filter((r) => r.status === "approved" && !r.uploaded) : receipts;
  return {
    from,
    to,
    branchName: branch.name,
    receipts: list,
    totals: {
      count: list.length,
      pending: receipts.filter((r) => r.status === "pending").length,
      awaitingUpload: receipts.filter((r) => r.status === "approved" && !r.uploaded).length,
      uploaded: receipts.filter((r) => r.uploaded).length,
      withDiffs: receipts.filter((r) => r.status !== "rejected" && r.diffCount > 0).length,
      value: round2(list.filter((r) => r.status !== "rejected").reduce((sum, r) => sum + r.invoiceTotal, 0)),
    },
  };
}
