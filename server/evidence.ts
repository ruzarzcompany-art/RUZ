/**
 * «فواتير الخصم»: دليل مصوّر لكل فاتورة عليها خصم.
 *
 * المشكلة: فاتورة فوديكس تصل «سِجل» متأخرة دقائق (السحب دوري)، فلقطة «الآن» لا
 * تُظهر لحظة الخصم. الحل: لا تُؤخذ اللقطة من البث المباشر بل من **تسجيل** جهاز
 * التسجيل عند وقت الفاتورة نفسه:
 *
 *   1. مزامنة فوديكس ترى فاتورة عليها خصم ← `queueEvidence` يسجّل صفاً «بانتظار».
 *   2. جهاز التحليل داخل المطعم يأخذ المهام المعلّقة مع نبضه الدوري (`evidenceJobs`).
 *   3. يفتح تسجيل كل كاميرا مطلوبة عند وقت الفاتورة، ويرسل اللقطات حدثاً `evidence`.
 *   4. `ingestEvidence` يحفظ اللقطات ويربطها بالصف، فتظهر في شيت «فواتير الخصم».
 *
 * لا ذكاء اصطناعي هنا ولا تحليل: الكاشير معروف من فوديكس، والصورة دليل للمراجعة —
 * فالتكلفة صفر مهما كثرت الفواتير.
 */

import { and, asc, desc, eq, gte, inArray, lt, or, isNull, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import {
  employees,
  foodicsOrders,
  surveillanceCameras,
  surveillanceEvidence,
  surveillanceFrames,
  surveillancePosEvents,
} from "../db/schema.js";
import { controlSettingsFor } from "./control.js";
import type { BranchRow } from "./routes/surveillance.js";
import { loadImage, saveImage } from "./vision.js";

type CameraRow = typeof surveillanceCameras.$inferSelect;

/** الفاتورة الأقدم من هذا لا تُطلب لقطاتها (سحب تاريخي، أو جهاز متوقف طويلاً). */
export const EVIDENCE_MAX_AGE_MS = 48 * 3600_000;
/** لا تُعاد المهمة للجهاز قبل مرور هذه المدة على آخر محاولة. */
const RETRY_AFTER_MS = 3 * 60_000;
const MAX_ATTEMPTS = 5;
const MAX_JOBS_PER_BEAT = 2;
const MAX_SHOTS = 8;
const MAX_IMAGE_BYTES = 1_500_000;
/** لقطة واحدة لكل كاميرا عند وقت الفاتورة نفسه — ثلاث كاميرات = ثلاث صور في اللحظة ذاتها. */
export const EVIDENCE_OFFSETS_SECONDS = [0];

/** الرقم الذي يعرف به جهاز التحليل الكاميرا (قناتها في جهاز التسجيل). */
export function agentKey(camera: { cameraNumber: string; agentNumber?: string | null }): string {
  return (camera.agentNumber ?? "").trim() || camera.cameraNumber;
}

const shortNumber = (value: string) => value.replace(/^\D+/, "").replace(/^0+(?=\d)/, "") || value;

/** الكاميرا التي يقصدها الجهاز برقمه — تُطابَق برقم الجهاز أولاً ثم برقم «سِجل». */
export function cameraForAgentNumber<T extends { cameraNumber: string; agentNumber?: string | null }>(
  cameras: T[],
  number: string,
): T | undefined {
  const wanted = number.trim();
  if (!wanted) return undefined;
  return (
    cameras.find((camera) => agentKey(camera) === wanted) ??
    cameras.find((camera) => shortNumber(agentKey(camera)) === shortNumber(wanted))
  );
}

export function parseCameraList(value: string): string[] {
  return [...new Set(value.split(/[,،\s]+/).map((part) => part.trim()).filter(Boolean))];
}

/** يسجّل طلب لقطات لفاتورة خصم — مرة واحدة لكل حدث كاشير. */
export async function queueEvidence(
  branch: BranchRow,
  input: {
    posEventId: number;
    invoiceRef: string;
    orderNumber: string;
    occurredAt: Date;
    cashierEmployeeId: number | null;
    cashierName: string;
    amount: number;
    total: number;
  },
): Promise<boolean> {
  const settings = await controlSettingsFor(branch.id);
  const cameras = parseCameraList(settings.evidenceCameras);
  const tooOld = Date.now() - input.occurredAt.getTime() > EVIDENCE_MAX_AGE_MS;
  const db = getDb();
  const inserted = await db
    .insert(surveillanceEvidence)
    .values({
      branchId: branch.id,
      kind: "discount",
      posEventId: input.posEventId,
      invoiceRef: input.invoiceRef.slice(0, 100),
      orderNumber: input.orderNumber.slice(0, 50),
      occurredAt: input.occurredAt,
      cashierEmployeeId: input.cashierEmployeeId,
      cashierName: input.cashierName.slice(0, 150),
      amount: input.amount,
      total: input.total,
      cameraNumbers: cameras.join(","),
      // الفاتورة تُسجَّل في الشيت دائماً؛ اللقطات تُطلب فقط إن كانت حديثة وحُدّدت كاميرات
      status: cameras.length === 0 || tooOld ? "failed" : "pending",
      error: cameras.length === 0 ? "لم تُحدَّد كاميرات للّقطات" : tooOld ? "فاتورة قديمة — لا تُطلب لقطاتها" : "",
    })
    .onConflictDoNothing({ target: surveillanceEvidence.posEventId })
    .returning({ id: surveillanceEvidence.id });
  return inserted.length > 0;
}

export interface EvidenceJob {
  id: number;
  at: string;
  offsets: number[];
  /** أرقام الكاميرات كما يعرفها الجهاز */
  cameras: string[];
}

/** المهام المعلّقة التي يأخذها الجهاز مع نبضه. تُحسب المحاولة عند التسليم. */
export async function evidenceJobs(branchId: number): Promise<EvidenceJob[]> {
  const db = getDb();
  const now = new Date();
  const pending = await db
    .select()
    .from(surveillanceEvidence)
    .where(
      and(
        eq(surveillanceEvidence.branchId, branchId),
        eq(surveillanceEvidence.status, "pending"),
        or(isNull(surveillanceEvidence.lastTriedAt), lt(surveillanceEvidence.lastTriedAt, new Date(now.getTime() - RETRY_AFTER_MS))),
      ),
    )
    .orderBy(asc(surveillanceEvidence.occurredAt))
    .limit(MAX_JOBS_PER_BEAT + 4);
  if (pending.length === 0) return [];

  const cameras = await db
    .select()
    .from(surveillanceCameras)
    .where(eq(surveillanceCameras.branchId, branchId));
  const byNumber = new Map(cameras.map((camera) => [camera.cameraNumber, camera]));
  const jobs: EvidenceJob[] = [];
  for (const row of pending) {
    // العمر يُحسب من وقت طلب اللقطات لا من وقت الفاتورة: فواتير سابقة تُسحب لقطاتها بطلب المالك
    const expired = now.getTime() - row.createdAt.getTime() > EVIDENCE_MAX_AGE_MS;
    if (expired || row.attempts >= MAX_ATTEMPTS) {
      await db
        .update(surveillanceEvidence)
        .set({
          status: "failed",
          error: row.error || (expired ? "لم يصل جهاز التحليل إلى التسجيل خلال 48 ساعة" : "تعذّر جلب اللقطات بعد عدة محاولات"),
        })
        .where(eq(surveillanceEvidence.id, row.id));
      continue;
    }
    if (jobs.length >= MAX_JOBS_PER_BEAT) continue;
    const wanted = parseCameraList(row.cameraNumbers)
      .map((number) => byNumber.get(number))
      .filter((camera): camera is CameraRow => Boolean(camera && camera.isActive));
    if (wanted.length === 0) {
      await db
        .update(surveillanceEvidence)
        .set({ status: "failed", error: "الكاميرات المحدّدة غير موجودة أو موقوفة" })
        .where(eq(surveillanceEvidence.id, row.id));
      continue;
    }
    await db
      .update(surveillanceEvidence)
      .set({ attempts: row.attempts + 1, lastTriedAt: now })
      .where(eq(surveillanceEvidence.id, row.id));
    jobs.push({
      id: row.id,
      at: row.occurredAt.toISOString(),
      offsets: EVIDENCE_OFFSETS_SECONDS,
      cameras: wanted.map(agentKey),
    });
  }
  return jobs;
}

function decodeJpeg(value: unknown): Buffer | null {
  if (typeof value !== "string" || !value) return null;
  const data = Buffer.from(value.replace(/^data:[^,]+,/, ""), "base64");
  if (data.byteLength < 100 || data.byteLength > MAX_IMAGE_BYTES || data[0] !== 0xff || data[1] !== 0xd8) return null;
  return data;
}

/** يستقبل لقطات مهمة من الجهاز: `{ jobId, shots: [{ cameraNumber, image, at, live }], error }`. */
export async function ingestEvidence(
  branch: BranchRow,
  raw: Record<string, unknown>,
): Promise<{ ok: boolean; type: string; saved?: number; error?: string }> {
  const type = "evidence";
  const jobId = Math.round(Number(raw.jobId));
  const db = getDb();
  const [row] = Number.isInteger(jobId)
    ? await db
        .select()
        .from(surveillanceEvidence)
        .where(and(eq(surveillanceEvidence.id, jobId), eq(surveillanceEvidence.branchId, branch.id)))
    : [];
  if (!row) return { ok: false, type, error: "المهمة غير معروفة" };
  // الجهاز يرسل لقطات كل كاميرا في طلب مستقل: المهمة «done» بعد أول طلب تبقى تقبل بقية
  // الكاميرات حتى يكتمل العدد. اللقطة المكرّرة (نفس الكاميرا والوقت) تُهمل.
  if (row.frameIds.length >= MAX_SHOTS) return { ok: true, type, saved: 0 };
  const existing = row.frameIds.length
    ? await db
        .select({ cameraId: surveillanceFrames.cameraId, capturedAt: surveillanceFrames.capturedAt })
        .from(surveillanceFrames)
        .where(inArray(surveillanceFrames.id, row.frameIds))
    : [];
  const seen = new Set(existing.map((frame) => `${frame.cameraId}:${frame.capturedAt.getTime()}`));

  const cameras = await db.select().from(surveillanceCameras).where(eq(surveillanceCameras.branchId, branch.id));
  const shots = Array.isArray(raw.shots) ? raw.shots.slice(0, MAX_SHOTS - row.frameIds.length) : [];
  const wanted = new Set(parseCameraList(row.cameraNumbers));
  const frameIds: number[] = [];
  for (const item of shots) {
    if (!item || typeof item !== "object") continue;
    const shot = item as Record<string, unknown>;
    const camera = cameraForAgentNumber(cameras, String(shot.cameraNumber ?? ""));
    const image = decodeJpeg(shot.image);
    // تُقبل لقطات الكاميرات المطلوبة لهذه الفاتورة فقط
    if (!camera || !image || !wanted.has(camera.cameraNumber)) continue;
    const at = new Date(typeof shot.at === "string" || typeof shot.at === "number" ? shot.at : row.occurredAt);
    const capturedAt = Number.isNaN(at.getTime()) ? row.occurredAt : at;
    const key = `${camera.id}:${capturedAt.getTime()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const live = shot.live === true;
    const caption = `كاميرا ${camera.cameraNumber}${camera.name ? ` — ${camera.name.replace(/^كاميرا\s*\d+\s*[—-]\s*/, "")}` : ""}${live ? " (بث مباشر — لا تسجيل عند وقت الفاتورة)" : ""}`;
    const [frame] = await db
      .insert(surveillanceFrames)
      .values({
        branchId: branch.id,
        cameraId: camera.id,
        capturedAt,
        // «edge» لا تُحذف مع تنظيف لقطات الكشف الدوري
        source: "edge",
        cameraState: "ok",
        analysisJson: JSON.stringify({ summary: `فاتورة خصم ${row.invoiceRef}`, findings: [], caption }),
      })
      .returning({ id: surveillanceFrames.id });
    const imageKey = `frames/${branch.id}/${camera.id}/${frame.id}`;
    await saveImage(imageKey, image, "image/jpeg");
    await db.update(surveillanceFrames).set({ imageKey }).where(eq(surveillanceFrames.id, frame.id));
    frameIds.push(frame.id);
  }

  const error = String(raw.error ?? "").slice(0, 300);
  if (frameIds.length === 0) {
    if (row.status === "done") return { ok: true, type, saved: 0 };
    // بلا لقطات: تبقى معلّقة لتُعاد المحاولة (حتى الحد الأقصى) ويُحفظ سبب الإخفاق
    await db
      .update(surveillanceEvidence)
      .set({ error: error || "لم تصل لقطات صالحة من الجهاز" })
      .where(eq(surveillanceEvidence.id, row.id));
    return { ok: true, type, saved: 0 };
  }
  await db
    .update(surveillanceEvidence)
    .set({ status: "done", frameIds: [...row.frameIds, ...frameIds], doneAt: row.doneAt ?? new Date(), error: error || row.error })
    .where(eq(surveillanceEvidence.id, row.id));
  return { ok: true, type, saved: frameIds.length };
}

/** صفوف شيت «فواتير الخصم» لفترة، الأحدث أولاً، مع ملخص لكل كاشير. */
export async function listEvidence(branchId: number, start: Date, end: Date) {
  const db = getDb();
  const rows = await db
    .select({ evidence: surveillanceEvidence, employeeName: employees.fullName })
    .from(surveillanceEvidence)
    .leftJoin(employees, eq(employees.id, surveillanceEvidence.cashierEmployeeId))
    .where(
      and(
        eq(surveillanceEvidence.branchId, branchId),
        gte(surveillanceEvidence.occurredAt, start),
        lt(surveillanceEvidence.occurredAt, end),
      ),
    )
    .orderBy(desc(surveillanceEvidence.occurredAt))
    .limit(1000);
  const invoices = rows.map(({ evidence, employeeName }) => ({
    id: evidence.id,
    occurredAt: evidence.occurredAt,
    invoiceRef: evidence.invoiceRef,
    orderNumber: evidence.orderNumber,
    cashier: employeeName ?? evidence.cashierName ?? "",
    cashierEmployeeId: evidence.cashierEmployeeId,
    amount: evidence.amount,
    total: evidence.total,
    cameraNumbers: evidence.cameraNumbers,
    status: evidence.status,
    error: evidence.error,
    shots: evidence.frameIds.length,
  }));
  const byCashier = new Map<string, { cashier: string; count: number; amount: number }>();
  for (const invoice of invoices) {
    const key = invoice.cashier || "غير محدد";
    const entry = byCashier.get(key) ?? { cashier: key, count: 0, amount: 0 };
    entry.count += 1;
    entry.amount = Math.round((entry.amount + invoice.amount) * 100) / 100;
    byCashier.set(key, entry);
  }
  return {
    invoices,
    cashiers: [...byCashier.values()].sort((a, b) => b.amount - a.amount),
    totals: {
      count: invoices.length,
      amount: Math.round(invoices.reduce((sum, invoice) => sum + invoice.amount, 0) * 100) / 100,
      pending: invoices.filter((invoice) => invoice.status === "pending").length,
    },
  };
}

/** صور فاتورة واحدة بترتيب الكاميرات ثم الوقت. */
export async function evidenceFrames(branchId: number, evidenceId: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(surveillanceEvidence)
    .where(and(eq(surveillanceEvidence.id, evidenceId), eq(surveillanceEvidence.branchId, branchId)));
  if (!row || row.frameIds.length === 0) return [];
  const frames = await db
    .select()
    .from(surveillanceFrames)
    .where(and(inArray(surveillanceFrames.id, row.frameIds), eq(surveillanceFrames.branchId, branchId)))
    .orderBy(asc(surveillanceFrames.capturedAt));
  // بترتيب أرقام الكاميرات كما يراها المالك، ثم بالوقت
  const cameras = await db
    .select({ id: surveillanceCameras.id, cameraNumber: surveillanceCameras.cameraNumber })
    .from(surveillanceCameras)
    .where(eq(surveillanceCameras.branchId, branchId));
  const numberOf = new Map(cameras.map((camera) => [camera.id, camera.cameraNumber]));
  frames.sort((a, b) =>
    (numberOf.get(a.cameraId) ?? "").localeCompare(numberOf.get(b.cameraId) ?? "", "en", { numeric: true }),
  );
  const out: Array<{ id: number; capturedAt: Date; image: string; caption?: string }> = [];
  for (const frame of frames) {
    const image = frame.imageKey ? await loadImage(frame.imageKey).catch(() => null) : null;
    if (!image) continue;
    let caption: string | undefined;
    try {
      caption = (JSON.parse(frame.analysisJson || "{}") as { caption?: string }).caption;
    } catch {
      caption = undefined;
    }
    out.push({
      id: frame.id,
      capturedAt: frame.capturedAt,
      image: `data:${image.contentType};base64,${image.data.toString("base64")}`,
      ...(caption ? { caption } : {}),
    });
  }
  return out;
}

/** إعادة طلب لقطات فاتورة أخفقت (ما دام تسجيلها حديثاً). */
export async function retryEvidence(branchId: number, evidenceId: number): Promise<string | null> {
  const db = getDb();
  const [row] = await db
    .select()
    .from(surveillanceEvidence)
    .where(and(eq(surveillanceEvidence.id, evidenceId), eq(surveillanceEvidence.branchId, branchId)));
  if (!row) return "الفاتورة غير موجودة";
  if (row.status === "done") return "اللقطات محفوظة لهذه الفاتورة";
  const settings = await controlSettingsFor(branchId);
  const cameras = parseCameraList(row.cameraNumbers || settings.evidenceCameras);
  if (cameras.length === 0) return "حدّد كاميرات لقطات فواتير الخصم أولاً من «المستلمون والتصعيد»";
  await db
    .update(surveillanceEvidence)
    .set({ status: "pending", attempts: 0, lastTriedAt: null, error: "", cameraNumbers: cameras.join(","), createdAt: new Date() })
    .where(eq(surveillanceEvidence.id, row.id));
  return null;
}

/** أقصى عدد فواتير تُطلب لقطاتها في سحب واحد (الجهاز ينجز نحو فاتورتين في الدقيقة). */
const BACKFILL_MAX = 300;

/**
 * سحب لقطات فواتير خصم سابقة: يرجع إلى تسجيل جهاز التسجيل عند وقت صدور كل فاتورة في
 * الفترة. يشمل الفواتير التي سبقت تشغيل الميزة (لا صف لها)، والتي أخفقت لقطاتها، والتي
 * تنقصها كاميرات. ينجح ما دام تسجيل ذلك الوقت محفوظاً في جهاز التسجيل.
 */
export async function backfillEvidence(branch: BranchRow, start: Date, end: Date) {
  const db = getDb();
  const settings = await controlSettingsFor(branch.id);
  const cameras = parseCameraList(settings.evidenceCameras);
  if (cameras.length === 0) return { error: "حدّد كاميرات لقطات فواتير الخصم أولاً من «المستلمون والتصعيد»" };

  const events = await db
    .select({ event: surveillancePosEvents, evidence: surveillanceEvidence })
    .from(surveillancePosEvents)
    .leftJoin(surveillanceEvidence, eq(surveillanceEvidence.posEventId, surveillancePosEvents.id))
    .where(
      and(
        eq(surveillancePosEvents.branchId, branch.id),
        eq(surveillancePosEvents.eventType, "discount"),
        eq(surveillancePosEvents.source, "foodics"),
        gte(surveillancePosEvents.occurredAt, start),
        lt(surveillancePosEvents.occurredAt, end),
      ),
    )
    .orderBy(desc(surveillancePosEvents.occurredAt))
    .limit(BACKFILL_MAX);

  const refs = [...new Set(events.map(({ event }) => event.orderRef).filter(Boolean))];
  const orders = refs.length
    ? await db
        .select({ reference: foodicsOrders.reference, orderNumber: foodicsOrders.orderNumber, total: foodicsOrders.total })
        .from(foodicsOrders)
        .where(and(eq(foodicsOrders.branchId, branch.id), inArray(foodicsOrders.reference, refs)))
    : [];
  const orderByRef = new Map(orders.map((order) => [order.reference, order]));

  let added = 0;
  let requeued = 0;
  let complete = 0;
  const now = new Date();
  for (const { event, evidence } of events) {
    if (!evidence) {
      const order = orderByRef.get(event.orderRef);
      const inserted = await db
        .insert(surveillanceEvidence)
        .values({
          branchId: branch.id,
          kind: "discount",
          posEventId: event.id,
          invoiceRef: event.orderRef,
          orderNumber: order?.orderNumber ?? "",
          occurredAt: event.occurredAt,
          cashierEmployeeId: event.cashierEmployeeId,
          cashierName: event.cashierName,
          amount: event.amount,
          total: order?.total ?? 0,
          cameraNumbers: cameras.join(","),
          status: "pending",
        })
        .onConflictDoNothing({ target: surveillanceEvidence.posEventId })
        .returning({ id: surveillanceEvidence.id });
      added += inserted.length;
      continue;
    }
    // فاتورة لها صف: تُعاد إن أخفقت أو نقصتها كاميرات (لقطاتها المحفوظة تبقى والمكرّر يُهمل)
    const covered = evidence.frameIds.length
      ? new Set(
          (
            await db
              .select({ cameraNumber: surveillanceCameras.cameraNumber })
              .from(surveillanceFrames)
              .innerJoin(surveillanceCameras, eq(surveillanceCameras.id, surveillanceFrames.cameraId))
              .where(inArray(surveillanceFrames.id, evidence.frameIds))
          ).map((frame) => frame.cameraNumber),
        )
      : new Set<string>();
    const missing = cameras.filter((number) => !covered.has(number));
    if (missing.length === 0 || evidence.status === "pending") {
      complete += missing.length === 0 ? 1 : 0;
      continue;
    }
    await db
      .update(surveillanceEvidence)
      .set({ status: "pending", attempts: 0, lastTriedAt: null, error: "", cameraNumbers: cameras.join(","), createdAt: now })
      .where(eq(surveillanceEvidence.id, evidence.id));
    requeued += 1;
  }
  return { added, requeued, complete, total: events.length, capped: events.length >= BACKFILL_MAX };
}

/** عدد المهام المعلّقة — يُعرض في حالة الجهاز. */
export async function pendingEvidenceCount(branchId: number): Promise<number> {
  const db = getDb();
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(surveillanceEvidence)
    .where(and(eq(surveillanceEvidence.branchId, branchId), eq(surveillanceEvidence.status, "pending")));
  return row?.count ?? 0;
}
