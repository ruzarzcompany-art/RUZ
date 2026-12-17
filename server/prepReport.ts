/**
 * خطة التحضير اليومية لمدير المطعم وتقرير التحضير للمالك.
 *
 * كل مساء تُرسل خطة الغد واتساب لمدير المطعم (البنود الثابتة: دجاج شواية، دجاج على الفحم،
 * الأرز والإيدامات) وتُحفظ نسخة مما أُرسل. في الصباح، بعد اكتمال يوم العمل وسحب استهلاكه من
 * فوديكس، يُقارن المرسَل بالفعلي لكل بند: المباع، المنتَج، الهدر. ما حُضّر فوق الحد الأعلى
 * (الكمية + الهامش) ولم يُبع يظهر «زيادة تحضير» بتكلفتها ويُرسل للمالك — للمراجعة والمساءلة
 * لا للخصم: قد يكون سببها خارجاً عن مدير المطعم.
 *
 * `buildPrepReport` صِرفة بلا قاعدة بيانات.
 */

import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { branches, controlRecipients, financeSettings, foodicsInventoryEvents, inventoryItems, inventoryMovements, prepPlans } from "../db/schema.js";
import { norm } from "./bank.js";
import { sendWhatsapp, whatsappConfig } from "./control.js";
import { businessDateNow } from "./dayClose.js";
import { addDays, dailyItems, prepGroups, prepPlan, prepPlanMessages, productRename, WEEKDAYS, weekdayOf, type PrepGroup } from "./salesInsights.js";
import { safeTimeZone, wallPartsInZone } from "./time.js";

type BranchRow = typeof branches.$inferSelect;
const r2 = (n: number) => Math.round(n * 100) / 100;
const qty = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 2 });
const rowsOf = (r: unknown): Array<Record<string, unknown>> => (Array.isArray(r) ? r : ((r as { rows?: Array<Record<string, unknown>> })?.rows ?? []));

/** بند كما أُرسل لمدير المطعم. */
export type SentGroup = { name: string; stock: string; unit: string; forecast: number; prepare: number; limit: number; plates: number | null; countUnit: string };
/** حركة مادة المخزون في يوم: المستهلك حسب الوصفات، المنتَج، والهدر المسجَّل. */
export type StockDay = { consumed: number; produced: number; waste: number; unit: string; unitCost: number };

export type PrepReportRow = ReturnType<typeof buildPrepReport>["rows"][number];

/**
 * تقرير يوم واحد. لكل بند:
 *   المحضَّر = المنتَج المسجَّل في فوديكس، وإن لم يُسجَّل إنتاج فالمباع + الهدر.
 *   الزيادة = المحضَّر − الأكبر من (الحد الأعلى، المباع): ما بيع لا يُحسب زيادة ولو تجاوز الحد.
 */
export function buildPrepReport(input: { date: string; groups: PrepGroup[]; sent: SentGroup[] | null; sentTo: string; sold: Map<string, number>; stock: Map<string, StockDay> }) {
  const rows = input.groups.map((g) => {
    const counted = !/صحن|طبق/.test(g.unit) && g.products.length > 0;
    const soldCount = g.products.reduce((s, p) => s + (input.sold.get(norm(p.name)) ?? 0) * p.factor, 0);
    const st = input.stock.get(norm(g.stock)) ?? null;
    // بالحبة: المباع من الفواتير بنصيب كل صنف. بالصحن: كيلو المادة المستهلك حسب الوصفات.
    const used = counted ? soldCount : (st?.consumed ?? 0);
    const produced = st?.produced ?? 0;
    const waste = st?.waste ?? 0;
    const prepared = produced > 0 ? produced : used + waste;
    const sent = input.sent?.find((x) => norm(x.name) === norm(g.name)) ?? null;
    const over = sent ? Math.max(0, prepared - Math.max(sent.limit, used)) : null;
    return {
      name: g.name,
      stock: g.stock,
      unit: sent?.unit || (counted ? g.unit : (st?.unit ?? g.unit)),
      countUnit: g.unit,
      sent: sent ? { forecast: sent.forecast, prepare: sent.prepare, limit: sent.limit } : null,
      soldCount: r2(soldCount),
      used: r2(used),
      produced: r2(produced),
      waste: r2(waste),
      prepared: r2(prepared),
      over: over === null ? null : r2(over),
      overCost: over === null ? null : r2(over * (st?.unitCost ?? 0)),
      /** خطأ التوقّع: موجب = توقّعنا أكثر مما بيع */
      errorPct: sent && used > 0 ? Math.round(((sent.forecast - used) / used) * 100) : null,
    };
  });
  const charged = rows.filter((r) => (r.over ?? 0) > 0);
  const errors = rows.map((r) => r.errorPct).filter((e): e is number => e !== null);
  return {
    date: input.date,
    weekday: WEEKDAYS[weekdayOf(input.date)],
    planSent: Boolean(input.sent),
    sentTo: input.sentTo,
    rows,
    overCost: r2(charged.reduce((s, r) => s + (r.overCost ?? 0), 0)),
    avgErrorPct: errors.length ? Math.round(errors.reduce((s, e) => s + Math.abs(e), 0) / errors.length) : null,
  };
}

export type PrepDayReport = ReturnType<typeof buildPrepReport>;

/** مجموع الفترة لكل بند: ما أُرسل، ما بيع، الهدر، الزيادة وتكلفتها، ومتوسط خطأ التوقّع. */
export function summarizePrepReports(days: PrepDayReport[]) {
  const by = new Map<string, { name: string; unit: string; days: number; sent: number; used: number; prepared: number; waste: number; over: number; overCost: number; overDays: number; errors: number[] }>();
  for (const day of days) {
    for (const r of day.rows) {
      const t = by.get(r.name) ?? { name: r.name, unit: r.unit, days: 0, sent: 0, used: 0, prepared: 0, waste: 0, over: 0, overCost: 0, overDays: 0, errors: [] };
      if (r.unit) t.unit = r.unit;
      t.used += r.used;
      t.prepared += r.prepared;
      t.waste += r.waste;
      if (r.sent) {
        t.days++;
        t.sent += r.sent.prepare;
        t.over += r.over ?? 0;
        t.overCost += r.overCost ?? 0;
        if ((r.over ?? 0) > 0) t.overDays++;
      }
      if (r.errorPct !== null) t.errors.push(Math.abs(r.errorPct));
      by.set(r.name, t);
    }
  }
  const rows = [...by.values()].map((t) => ({ name: t.name, unit: t.unit, days: t.days, sent: r2(t.sent), used: r2(t.used), prepared: r2(t.prepared), waste: r2(t.waste), over: r2(t.over), overCost: r2(t.overCost), overDays: t.overDays, avgErrorPct: t.errors.length ? Math.round(t.errors.reduce((a, b) => a + b, 0) / t.errors.length) : null }));
  return { rows, overCost: r2(rows.reduce((s, r) => s + r.overCost, 0)), daysWithPlan: days.filter((d) => d.planSent).length, days: days.length };
}

/** نص تقرير اليوم للمالك. */
export function prepReportMessage(report: PrepDayReport, branchName: string): string {
  const lines = [`*تقرير تحضير ${report.weekday} ${report.date}*`, branchName ? `الفرع: ${branchName}` : ""].filter(Boolean);
  if (!report.planSent) lines.push("لم تُرسل خطة لمدير المطعم لهذا اليوم — الأرقام للاطلاع فقط.");
  for (const r of report.rows) {
    if (!r.sent && !(r.used > 0) && !(r.waste > 0)) continue;
    const parts = [r.sent ? `أُرسل ${qty(r.sent.prepare)} (الحد ${qty(r.sent.limit)})` : "", `بيع ${qty(r.used)}`, r.produced > 0 ? `أُنتج ${qty(r.produced)}` : "", r.waste > 0 ? `هدر ${qty(r.waste)}` : ""].filter(Boolean);
    const verdict = r.over === null ? "" : r.over > 0 ? ` ← *زيادة ${qty(r.over)} ${r.unit}*${r.overCost ? ` ≈ ${qty(r.overCost)} ريال` : ""}` : " ← ضمن الحد";
    lines.push(`• *${r.name}* (${r.unit || r.countUnit}): ${parts.join(" · ")}${verdict}`);
  }
  if (report.planSent) lines.push("", report.overCost > 0 ? `إجمالي زيادة التحضير: *${qty(report.overCost)} ريال* — للمراجعة مع مدير المطعم، وقد لا يكون السبب منه.` : "لا زيادة تحضير فوق الحد.");
  if (report.avgErrorPct !== null) lines.push(`متوسط خطأ التوقّع اليوم: ${report.avgErrorPct}٪ (يدخل في تصحيح توقّع الأيام القادمة).`);
  return lines.join("\n");
}

/* ── قاعدة البيانات ──────────────────────────────────────────────── */

/** مستلمو واتساب الفعّالون لمستوى معيّن في الفرع (من «المستلمون والتصعيد»). */
export async function recipientsOf(branchId: number, tier: "manager" | "owner") {
  const rows = await getDb()
    .select({ name: controlRecipients.name, phone: controlRecipients.phone })
    .from(controlRecipients)
    .where(and(eq(controlRecipients.branchId, branchId), eq(controlRecipients.tier, tier), eq(controlRecipients.isActive, true)));
  const seen = new Set<string>();
  return rows.filter((r) => r.phone && !seen.has(r.phone) && seen.add(r.phone));
}

async function sendAll(people: Array<{ name: string; phone: string }>, messages: string[]) {
  const sentTo: string[] = [];
  const failed: string[] = [];
  for (const m of people) {
    let ok = true;
    for (const text of messages) {
      const result = await sendWhatsapp(m.phone, text);
      if (!result.ok) {
        ok = false;
        failed.push(`${m.name}: ${result.error}`);
        break;
      }
    }
    if (ok) sentTo.push(m.name);
  }
  return { sentTo, failed };
}

/** يرسل خطة يوم `target` لمدير المطعم ويحفظ ما أُرسل ليُقارن به تقرير اليوم. */
export async function sendPrepPlan(branch: BranchRow, target: string, today: string): Promise<{ ok: boolean; error?: string; sentTo: string[]; failed: string[]; messages: number }> {
  const none = { sentTo: [], failed: [], messages: 0 };
  if (!whatsappConfig().configured) return { ok: false, error: "واتساب غير مضبوط في البرنامج بعد.", ...none };
  const managers = await recipientsOf(branch.id, "manager");
  if (!managers.length) return { ok: false, error: "لا يوجد مستلم بمستوى «مدير المطعم» لهذا الفرع — أضفه من «الرقابة والكاميرات» ← «المستلمون والتصعيد».", ...none };
  const plan = await prepPlan(branch.id, target, branch.timezone, today);
  const groups: SentGroup[] = plan.groups.filter((g) => g.prepare > 0).map((g) => ({ name: g.name, stock: g.stock, unit: g.unit, forecast: g.forecast, prepare: g.prepare, limit: g.limit, plates: g.plates, countUnit: g.countUnit }));
  if (!groups.length) return { ok: false, error: "لا بنود في الخطة لهذا اليوم — لا شيء يُرسل.", ...none };
  const messages = prepPlanMessages(plan, branch.name);
  const { sentTo, failed } = await sendAll(managers, messages);
  if (sentTo.length) {
    const values = { branchId: branch.id, businessDate: target, groupsJson: JSON.stringify(groups), expectedSales: plan.expected.sales, sentTo: sentTo.join("، "), sentAt: new Date() };
    await getDb()
      .insert(prepPlans)
      .values(values)
      .onConflictDoUpdate({ target: [prepPlans.branchId, prepPlans.businessDate], set: { groupsJson: values.groupsJson, expectedSales: values.expectedSales, sentTo: values.sentTo, sentAt: values.sentAt } });
  }
  return sentTo.length ? { ok: true, sentTo, failed, messages: messages.length } : { ok: false, error: `تعذّر الإرسال: ${failed.join(" · ")}`.slice(0, 400), sentTo, failed, messages: messages.length };
}

function parseSent(raw: string): SentGroup[] {
  try {
    const list = JSON.parse(raw || "[]");
    return Array.isArray(list) ? (list as SentGroup[]).filter((g) => g && typeof g.name === "string" && Number.isFinite(g.limit)) : [];
  } catch {
    return [];
  }
}

/** تقارير التحضير لكل يوم في الفترة (الأيام المكتملة فقط: قبل `today`). */
export async function prepReports(branch: BranchRow, from: string, to: string, today: string): Promise<PrepDayReport[]> {
  const db = getDb();
  const end = to < today ? to : addDays(today, -1);
  if (end < from) return [];
  const { groups } = await prepGroups(branch.id);
  const stockNames = new Set(groups.map((g) => norm(g.stock)).filter(Boolean));
  const allItems = await db.select({ id: inventoryItems.id, code: inventoryItems.code, name: inventoryItems.name, unit: inventoryItems.unit, unitCost: inventoryItems.unitCost }).from(inventoryItems);
  const stockItems = allItems.filter((i) => stockNames.has(norm(i.name)));
  const ids = stockItems.map((i) => i.id);
  const movementsQuery: Promise<unknown> = ids.length
    ? db.execute(sql`
        select ${inventoryMovements.businessDate}::text as date, ${inventoryMovements.itemId} as item, ${inventoryMovements.reason} as reason, ${inventoryMovements.movementType} as kind, coalesce(sum(${inventoryMovements.quantity}), 0) as quantity
        from ${inventoryMovements}
        where ${inventoryMovements.branchId} = ${branch.id} and ${inventoryMovements.businessDate} >= ${from} and ${inventoryMovements.businessDate} <= ${end}
          and ${inArray(inventoryMovements.itemId, ids)} and ${inventoryMovements.reason} in ('consumption', 'manufacture', 'waste')
        group by 1, 2, 3, 4`)
    : Promise.resolve([]);
  const [snapshots, sold, rename, movements, events] = await Promise.all([
    db.select().from(prepPlans).where(and(eq(prepPlans.branchId, branch.id), gte(prepPlans.businessDate, from), lte(prepPlans.businessDate, end))),
    dailyItems(branch.id, from, end),
    productRename(),
    movementsQuery,
    db
      .select({ date: foodicsInventoryEvents.businessDate, name: foodicsInventoryEvents.itemName, sku: foodicsInventoryEvents.sku, quantity: foodicsInventoryEvents.quantity })
      .from(foodicsInventoryEvents)
      .where(and(eq(foodicsInventoryEvents.branchId, branch.id), eq(foodicsInventoryEvents.kind, "waste"), gte(foodicsInventoryEvents.businessDate, from), lte(foodicsInventoryEvents.businessDate, end))),
  ]);

  const stockByDay = new Map<string, Map<string, StockDay>>();
  const cell = (date: string, item: (typeof stockItems)[number]) => {
    const day = stockByDay.get(date) ?? new Map<string, StockDay>();
    stockByDay.set(date, day);
    const key = norm(item.name);
    const c = day.get(key) ?? { consumed: 0, produced: 0, waste: 0, unit: item.unit, unitCost: item.unitCost };
    day.set(key, c);
    return c;
  };
  const itemById = new Map(stockItems.map((i) => [i.id, i]));
  for (const m of rowsOf(movements)) {
    const item = itemById.get(Number(m.item));
    if (!item) continue;
    const c = cell(String(m.date), item);
    const q = Number(m.quantity) || 0;
    if (m.reason === "consumption" && m.kind === "out") c.consumed += q;
    else if (m.reason === "manufacture" && m.kind === "in") c.produced += q;
    else if (m.reason === "waste" && m.kind === "out") c.waste += q;
  }
  for (const e of events) {
    if (!e.date) continue;
    const item = stockItems.find((i) => (e.sku && norm(i.code) === norm(e.sku)) || norm(i.name) === norm(e.name));
    if (item) cell(String(e.date), item).waste += e.quantity;
  }

  const soldByDay = new Map<string, Map<string, number>>();
  for (const row of sold) {
    const day = soldByDay.get(row.date) ?? new Map<string, number>();
    soldByDay.set(row.date, day);
    for (const key of new Set([norm(rename(row.sku ?? "", row.name)), norm(row.name)])) day.set(key, (day.get(key) ?? 0) + row.quantity);
  }
  const snapshotAt = new Map(snapshots.map((s) => [String(s.businessDate), s]));

  const out: PrepDayReport[] = [];
  for (let d = from; d <= end; d = addDays(d, 1)) {
    const snap = snapshotAt.get(d);
    const soldDay = soldByDay.get(d);
    if (!snap && !soldDay) continue; // يوم بلا مبيعات ولا خطة (إغلاق)
    out.push(buildPrepReport({ date: d, groups, sent: snap?.sentTo ? parseSent(snap.groupsJson) : null, sentTo: snap?.sentTo ?? "", sold: soldDay ?? new Map(), stock: stockByDay.get(d) ?? new Map() }));
  }
  return out;
}

/* ── الإرسال الآلي ───────────────────────────────────────────────── */

const minutesOf = (value: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
};

export async function prepSettings(branchId: number) {
  const [row] = await getDb().select().from(financeSettings).where(eq(financeSettings.branchId, branchId));
  return { auto: row?.prepAuto ?? true, sendTime: row?.prepSendTime ?? "21:00", lastSent: row?.prepLastSent ?? "", reportTime: row?.prepReportTime ?? "09:00", lastReport: row?.prepLastReport ?? "" };
}

export async function patchPrepSettings(branchId: number, set: Partial<Pick<typeof financeSettings.$inferInsert, "prepAuto" | "prepSendTime" | "prepLastSent" | "prepReportTime" | "prepLastReport">>) {
  await getDb()
    .insert(financeSettings)
    .values({ branchId, ...set })
    .onConflictDoUpdate({ target: financeSettings.branchId, set: { ...set, updatedAt: new Date() } });
}

/**
 * ما يحين الآن: خطة الغد بعد `sendTime` (وقبل إقفال يوم العمل)، وتقرير أمس بعد `reportTime`.
 * صِرفة: تُرجع ما يجب إرساله ولا ترسل.
 */
export function prepDue(s: { auto: boolean; sendTime: string; lastSent: string; reportTime: string; lastReport: string }, now: { minutes: number; businessDate: string }) {
  const out: { plan: string | null; report: string | null } = { plan: null, report: null };
  if (!s.auto) return out;
  const send = minutesOf(s.sendTime);
  const report = minutesOf(s.reportTime);
  // يوم العمل يمتد حتى 4 فجراً: بعد منتصف الليل الساعة «أكبر» من أي وقت مسائي
  const clock = now.minutes < 4 * 60 ? now.minutes + 24 * 60 : now.minutes;
  const target = addDays(now.businessDate, 1);
  if (send !== null && clock >= (send < 4 * 60 ? send + 24 * 60 : send) && s.lastSent !== target) out.plan = target;
  const yesterday = addDays(now.businessDate, -1);
  if (report !== null && clock >= (report < 4 * 60 ? report + 24 * 60 : report) && s.lastReport !== yesterday) out.report = yesterday;
  return out;
}

/** نبضة الإرسال الآلي لكل الفروع الفعّالة. تُستدعى من النبض الدوري كل دقيقة. */
export async function runPrepTick(budgetMs = 20_000) {
  const started = Date.now();
  const result = { plans: 0, reports: 0 };
  if (!whatsappConfig().configured) return result;
  const list = await getDb().select().from(branches).where(eq(branches.isActive, true));
  for (const branch of list) {
    if (Date.now() - started > budgetMs) break;
    const tz = safeTimeZone(branch.timezone);
    const now = new Date();
    const p = wallPartsInZone(now, tz);
    const today = businessDateNow(tz, now);
    const settings = await prepSettings(branch.id);
    const due = prepDue(settings, { minutes: p.hour * 60 + p.minute, businessDate: today });
    if (due.plan) {
      // يُحجز التاريخ أولاً حتى لا يتكرر الإرسال لو تأخر التنفيذ
      await patchPrepSettings(branch.id, { prepLastSent: due.plan });
      const sent = await sendPrepPlan(branch, due.plan, today).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      if (sent.ok) result.plans++;
      else console.error(`[prep] تعذّر إرسال خطة ${due.plan} للفرع ${branch.id}: ${sent.error}`);
    }
    if (due.report) {
      await patchPrepSettings(branch.id, { prepLastReport: due.report });
      try {
        const [report] = await prepReports(branch, due.report, due.report, today);
        const owners = await recipientsOf(branch.id, "owner");
        if (report && owners.length) {
          const { sentTo } = await sendAll(owners, [prepReportMessage(report, branch.name)]);
          if (sentTo.length) result.reports++;
        }
      } catch (error) {
        console.error(`[prep] تعذّر تقرير تحضير ${due.report} للفرع ${branch.id}:`, error instanceof Error ? error.message : error);
      }
    }
  }
  return result;
}
