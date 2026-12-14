/**
 * تحليل المبيعات من فواتير فوديكس المحفوظة: نصائح التقرير الشهري، وخطة تحضير اليوم التالي.
 *
 * النصائح: مبيعات التعادل اليومية، ساعات العمل (آخر ساعة قوية = مدّد، أول ساعة ضعيفة = أخّر)،
 * الذروة، أقوى وأضعف أيام الأسبوع، وأثر نزول نسبة المشتريات.
 *
 * خطة التحضير: لكل صنف مبيع كميته أمس، ومتوسط 7 أيام، ومتوسط اليوم نفسه من الأسبوع (آخر 4)،
 * ومتوسط 30 يوماً، والتاريخ نفسه من الشهر الماضي — ومنها «المطلوب تحضيره» مع هامش أمان.
 * الدوال buildAdvice و buildPrepPlan صِرفة بلا قاعدة بيانات.
 */

import { and, eq, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { financeSettings, foodicsOrders } from "../db/schema.js";
import { norm } from "./bank.js";
import { safeTimeZone } from "./time.js";

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const rowsOf = (r: unknown): Array<Record<string, unknown>> => (Array.isArray(r) ? r : ((r as { rows?: Array<Record<string, unknown>> })?.rows ?? []));
const f0 = (n: number) => Math.round(Math.abs(n)).toLocaleString("en-US");

export const WEEKDAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
export const weekdayOf = (iso: string) => new Date(`${iso}T12:00:00Z`).getUTCDay();
export const addDays = (iso: string, days: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
/** الساعة 13 ← «1 ظهراً»، 0 ← «12 منتصف الليل». */
export function hourLabel(h: number) {
  const hour = ((h % 24) + 24) % 24;
  const n = hour % 12 === 0 ? 12 : hour % 12;
  const part = hour === 0 ? "منتصف الليل" : hour < 4 ? "بعد منتصف الليل" : hour < 12 ? "صباحاً" : hour < 16 ? "ظهراً" : hour < 18 ? "عصراً" : "مساءً";
  return `${n} ${part}`;
}

/* ── النصائح ─────────────────────────────────────────────────────── */

export type HourStat = { hour: number; sales: number; orders: number; days: number };
export type DayStat = { date: string; sales: number; orders: number };
export type Advice = { title: string; text: string; tone: "good" | "warn" | "bad" | "info" };

export type AdviceInput = {
  /** مبيعات الشهر بلا ضريبة */
  salesNet: number;
  salesGross: number;
  purchasesNet: number;
  commissions: number;
  /** المصاريف + البنود الدورية كاملة الشهر، بلا العمولات */
  fixedMonthly: number;
  daysInMonth: number;
  daysWithSales: number;
  discounts: number;
  deliveryGross: number;
  hours: HourStat[];
  days: DayStat[];
};

/** يوم العمل يبدأ 4 فجراً: ساعات ما بعد منتصف الليل تأتي آخر اليوم. */
const businessOrder = (hour: number) => (hour + 24 - 4) % 24;

export function buildAdvice(a: AdviceInput): Advice[] {
  const out: Advice[] = [];
  if (!(a.salesNet > 0) || !a.daysWithSales) return out;
  const avgDaily = a.salesGross / a.daysWithSales;

  // 1) مبيعات التعادل اليومية
  const variable = (a.purchasesNet + a.commissions) / a.salesNet;
  if (variable < 0.95 && a.fixedMonthly > 0) {
    const breakEvenDaily = ((a.fixedMonthly / (1 - variable)) * 1.15) / a.daysInMonth;
    const gap = breakEvenDaily - avgDaily;
    out.push(
      gap > 0
        ? {
            tone: "bad",
            title: "المبيعات اليومية المطلوبة",
            text: `ننصح بأن تبيع كل يوم ${f0(breakEvenDaily)} ريال على الأقل (بالضريبة) لتغطي مصاريفك؛ متوسطك الحالي ${f0(avgDaily)} ريال، أي ينقصك ${f0(gap)} ريال يومياً. وكل ريال فوق هذا الحد يبقى منه ${Math.round((1 - variable) * 100)} هللة ربحاً.`,
          }
        : {
            tone: "good",
            title: "المبيعات اليومية المطلوبة",
            text: `حد التعادل ${f0(breakEvenDaily)} ريال يومياً (بالضريبة) ومتوسطك ${f0(avgDaily)} ريال — فوق الحد بـ${f0(-gap)} ريال. حافظ على ألا ينزل يوم عن ${f0(breakEvenDaily)}.`,
          },
    );
    const targetCost = 0.38;
    const cost = a.purchasesNet / a.salesNet;
    if (cost > targetCost + 0.01) {
      const v2 = targetCost + a.commissions / a.salesNet;
      const be2 = ((a.fixedMonthly / (1 - v2)) * 1.15) / a.daysInMonth;
      out.push({
        tone: "warn",
        title: "نسبة المشتريات",
        text: `ننصح بإنزال المشتريات من ${round1(cost * 100)}٪ إلى 38٪ من المبيعات: يزيد الربح ${f0((cost - targetCost) * a.salesNet)} ريال في الشهر بالمبيعات نفسها، وينزل حد التعادل اليومي إلى ${f0(be2)} ريال. ابدأ بضبط كمية التحضير اليومية والهدر وسعر أكبر مورد.`,
      });
    }
  }

  // 2) ساعات العمل
  const hours = a.hours.filter((h) => h.sales > 0).sort((x, y) => businessOrder(x.hour) - businessOrder(y.hour));
  const totalHourSales = hours.reduce((s, h) => s + h.sales, 0);
  const open = hours.filter((h) => h.sales >= totalHourSales * 0.015);
  if (open.length >= 4) {
    const perDay = (h: HourStat) => h.sales / a.daysWithSales;
    const avgHour = totalHourSales / a.daysWithSales / open.length;
    const first = open[0];
    const last = open[open.length - 1];
    const peak = [...open].sort((x, y) => y.sales - x.sales).slice(0, 3).sort((x, y) => businessOrder(x.hour) - businessOrder(y.hour));
    const peakShare = Math.round((peak.reduce((s, h) => s + h.sales, 0) / totalHourSales) * 100);
    if (perDay(last) >= avgHour * 0.7) {
      out.push({
        tone: "good",
        title: "ساعات العمل",
        text: `ننصح بزيادة العمل ساعة إلى ${hourLabel(last.hour + 2)}: آخر ساعة عندك (${hourLabel(last.hour)}) ما زالت تبيع ${f0(perDay(last))} ريال في اليوم، قريباً من متوسط الساعة (${f0(avgHour)})، فالطلب لم ينتهِ عند الإغلاق. جرّبها أسبوعين وقارن.`,
      });
    } else if (perDay(last) < avgHour * 0.3) {
      out.push({
        tone: "info",
        title: "ساعات العمل",
        text: `آخر ساعة (${hourLabel(last.hour)}) تبيع ${f0(perDay(last))} ريال فقط في اليوم مقابل متوسط ${f0(avgHour)} للساعة: لا ننصح بالتمديد، ويكفيها موظف واحد أو إغلاق أبكر ساعة.`,
      });
    }
    if (perDay(first) < avgHour * 0.3) {
      out.push({
        tone: "info",
        title: "ساعة الفتح",
        text: `أول ساعة (${hourLabel(first.hour)}) تبيع ${f0(perDay(first))} ريال في اليوم فقط: اجعلها للتحضير بأقل عمالة، أو أخّر الفتح إلى ${hourLabel(first.hour + 1)}.`,
      });
    }
    out.push({
      tone: "info",
      title: "ساعات الذروة",
      text: `ذروتك عند ${peak.map((h) => hourLabel(h.hour)).join("، ")} وتأتي منها ${peakShare}٪ من المبيعات: يكون التحضير جاهزاً وكل العمالة على رأس العمل قبلها بنصف ساعة.`,
    });
  }

  // 3) أيام الأسبوع
  const byWeekday = new Map<number, { sales: number; n: number }>();
  for (const d of a.days) {
    const w = weekdayOf(d.date);
    const x = byWeekday.get(w) ?? { sales: 0, n: 0 };
    x.sales += d.sales;
    x.n++;
    byWeekday.set(w, x);
  }
  const week = [...byWeekday.entries()].filter(([, x]) => x.n >= 2).map(([w, x]) => ({ w, avg: x.sales / x.n }));
  if (week.length >= 5) {
    const sorted = [...week].sort((x, y) => y.avg - x.avg);
    const best = sorted[0];
    const worst = sorted[sorted.length - 1];
    if (best.avg > worst.avg * 1.15) {
      out.push({
        tone: "info",
        title: "أيام الأسبوع",
        text: `أقوى أيامك ${WEEKDAYS[best.w]} (متوسط ${f0(best.avg)} ريال) وأضعفها ${WEEKDAYS[worst.w]} (${f0(worst.avg)} ريال). ننصح بعرض خاص يوم ${WEEKDAYS[worst.w]}، وبزيادة التحضير والعمالة يوم ${WEEKDAYS[best.w]} حتى لا ينقطع صنف.`,
      });
    }
  }

  // 4) الخصومات والتوصيل
  const discountRate = a.salesGross > 0 ? (a.discounts / (a.salesGross + a.discounts)) * 100 : 0;
  if (discountRate > 3) {
    out.push({ tone: "warn", title: "الخصومات", text: `الخصومات ${round1(discountRate)}٪ من المبيعات (${f0(a.discounts)} ريال): راجع «فواتير الخصم» وحدّد من يحق له الخصم وبأي سقف.` });
  }
  const deliveryShare = a.salesGross > 0 ? (a.deliveryGross / a.salesGross) * 100 : 0;
  if (deliveryShare > 8) {
    out.push({ tone: "info", title: "تطبيقات التوصيل", text: `التطبيقات ${round1(deliveryShare)}٪ من مبيعاتك: ننصح بأن تكون أسعار قائمة التطبيق أعلى من المحل بما يغطي العمولة، وأن تُراجع العروض الممولة منك.` });
  }
  return out;
}

/* ── خطة التحضير ─────────────────────────────────────────────────── */

export type ItemDay = { date: string; name: string; quantity: number };
export type PrepComponent = { name: string; match: string; factor: number };

/** مكوّنات مقترحة حين لا يضبط المالك شيئاً: الدجاج بالحبة من أرباعه وأنصافه. */
export const DEFAULT_COMPONENTS: PrepComponent[] = [
  { name: "دجاج (حبة)", match: "quarter grill", factor: 0.25 },
  { name: "دجاج (حبة)", match: "half grill", factor: 0.5 },
  { name: "دجاج (حبة)", match: "half a grill", factor: 0.5 },
  { name: "دجاج (حبة)", match: "ربع دجاج", factor: 0.25 },
  { name: "دجاج (حبة)", match: "نص دجاج", factor: 0.5 },
  { name: "دجاج (حبة)", match: "نصف دجاج", factor: 0.5 },
];

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

export function buildPrepPlan(input: { target: string; openDates: string[]; items: ItemDay[]; itemHours: Array<{ name: string; hour: number; quantity: number }>; daySales: DayStat[]; components: PrepComponent[]; buffer?: number }) {
  const { target } = input;
  const buffer = input.buffer ?? 0.1;
  const open = [...new Set(input.openDates)].filter((d) => d < target).sort();
  const weekday = weekdayOf(target);
  const yesterday = open[open.length - 1] ?? null;
  const last7 = open.slice(-7);
  const last30 = open.slice(-30);
  const sameWeekday = open.filter((d) => weekdayOf(d) === weekday).slice(-4);
  const lastMonthDate = (() => {
    const d = new Date(`${target}T12:00:00Z`);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 1);
    const max = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, max));
    return d.toISOString().slice(0, 10);
  })();

  /** توقّع موزون: نصف الوزن لليوم نفسه من الأسبوع، ثم آخر 7 أيام، ثم 30 يوماً. */
  const forecastOf = (at: (date: string) => number) => {
    const avg = (dates: string[]) => mean(dates.map(at));
    const parts: Array<[number | null, number]> = [
      [avg(sameWeekday), 0.5],
      [avg(last7), 0.3],
      [avg(last30), 0.2],
    ];
    const usable = parts.filter((p): p is [number, number] => p[0] !== null);
    const weight = usable.reduce((s, p) => s + p[1], 0);
    const value = weight ? usable.reduce((s, p) => s + p[0] * p[1], 0) / weight : 0;
    return { value, sameWeekday: avg(sameWeekday), avg7: avg(last7), avg30: avg(last30) };
  };

  const byItem = new Map<string, Map<string, number>>();
  for (const row of input.items) {
    if (!row.name || !(row.quantity > 0)) continue;
    const m = byItem.get(row.name) ?? new Map<string, number>();
    m.set(row.date, (m.get(row.date) ?? 0) + row.quantity);
    byItem.set(row.name, m);
  }
  const hoursByItem = new Map<string, Array<{ hour: number; quantity: number }>>();
  for (const h of input.itemHours) {
    const list = hoursByItem.get(h.name) ?? [];
    list.push({ hour: h.hour, quantity: h.quantity });
    hoursByItem.set(h.name, list);
  }

  const items = [...byItem.entries()]
    .map(([name, days]) => {
      const at = (date: string) => days.get(date) ?? 0;
      const f = forecastOf(at);
      // أقوى يوم في الأسبوع لهذا الصنف (آخر 30 يوم عمل)
      const perWeekday = new Map<number, number[]>();
      for (const d of last30) perWeekday.set(weekdayOf(d), [...(perWeekday.get(weekdayOf(d)) ?? []), at(d)]);
      const ranked = [...perWeekday.entries()].map(([w, v]) => ({ w, avg: mean(v) ?? 0 })).sort((x, y) => y.avg - x.avg);
      const hours = (hoursByItem.get(name) ?? []).sort((x, y) => y.quantity - x.quantity);
      const hourTotal = hours.reduce((s, h) => s + h.quantity, 0);
      const trend = f.avg7 !== null && f.avg30 !== null && f.avg30 > 0 ? (f.avg7 - f.avg30) / f.avg30 : 0;
      return {
        name,
        yesterday: yesterday ? at(yesterday) : null,
        avg7: f.avg7 === null ? null : round1(f.avg7),
        sameWeekday: f.sameWeekday === null ? null : round1(f.sameWeekday),
        avg30: f.avg30 === null ? null : round1(f.avg30),
        lastMonth: open.includes(lastMonthDate) ? at(lastMonthDate) : null,
        forecast: round1(f.value),
        prepare: Math.ceil(f.value * (1 + buffer) - 1e-9),
        trend: trend > 0.1 ? "up" : trend < -0.1 ? "down" : "flat",
        trendPct: Math.round(trend * 100),
        bestWeekday: ranked.length >= 5 && ranked[0].avg > (f.avg30 ?? 0) * 1.15 ? WEEKDAYS[ranked[0].w] : "",
        peakHours: hourTotal > 0 ? hours.slice(0, 2).filter((h) => h.quantity >= hourTotal * 0.1).sort((x, y) => businessOrder(x.hour) - businessOrder(y.hour)).map((h) => hourLabel(h.hour)) : [],
      };
    })
    .filter((i) => i.prepare >= 1)
    .sort((a, b) => b.forecast - a.forecast);

  // المكوّنات: مجموع (توقّع الصنف × نصيبه من المكوّن)
  const totals = new Map<string, { name: string; forecast: number; sources: string[] }>();
  for (const item of items) {
    for (const c of input.components) {
      if (!c.match || !(c.factor > 0) || !norm(item.name).includes(norm(c.match))) continue;
      const t = totals.get(c.name) ?? { name: c.name, forecast: 0, sources: [] };
      t.forecast += item.forecast * c.factor;
      t.sources.push(`${item.name} × ${c.factor}`);
      totals.set(c.name, t);
    }
  }
  const components = [...totals.values()].map((t) => ({ name: t.name, forecast: round1(t.forecast), prepare: Math.ceil(t.forecast * (1 + buffer) - 1e-9), sources: t.sources }));

  const salesAt = new Map(input.daySales.map((d) => [d.date, d]));
  const sales = forecastOf((d) => salesAt.get(d)?.sales ?? 0);
  const orders = forecastOf((d) => salesAt.get(d)?.orders ?? 0);
  return {
    target,
    weekday: WEEKDAYS[weekday],
    basis: { yesterday, days7: last7.length, sameWeekdays: sameWeekday, days30: last30.length, lastMonthDate: open.includes(lastMonthDate) ? lastMonthDate : null, buffer },
    expected: { sales: round2(sales.value), orders: Math.round(orders.value), sameWeekdaySales: sales.sameWeekday === null ? null : round2(sales.sameWeekday), avg7Sales: sales.avg7 === null ? null : round2(sales.avg7), avg30Sales: sales.avg30 === null ? null : round2(sales.avg30) },
    components,
    items,
  };
}

/* ── الاستعلامات ─────────────────────────────────────────────────── */

const closedIn = (branchId: number, from: string, to: string) =>
  and(eq(foodicsOrders.branchId, branchId), eq(foodicsOrders.state, "closed"), sql`${foodicsOrders.businessDate} >= ${from}`, sql`${foodicsOrders.businessDate} <= ${to}`);

export async function hourlySales(branchId: number, from: string, to: string, timeZone: string): Promise<HourStat[]> {
  const tz = safeTimeZone(timeZone);
  const res = await getDb().execute(sql`
    select extract(hour from (${foodicsOrders.openedAt} at time zone ${tz}))::int as hour, coalesce(sum(${foodicsOrders.total}), 0) as sales, count(*) as orders, count(distinct ${foodicsOrders.businessDate}) as days
    from ${foodicsOrders} where ${closedIn(branchId, from, to)} and ${foodicsOrders.openedAt} is not null group by 1 order by 1`);
  return rowsOf(res).map((r) => ({ hour: Number(r.hour), sales: round2(Number(r.sales)), orders: Number(r.orders), days: Number(r.days) }));
}

export async function dailySales(branchId: number, from: string, to: string): Promise<DayStat[]> {
  const res = await getDb().execute(sql`
    select ${foodicsOrders.businessDate}::text as date, coalesce(sum(${foodicsOrders.total}), 0) as sales, count(*) as orders
    from ${foodicsOrders} where ${closedIn(branchId, from, to)} group by 1 order by 1`);
  return rowsOf(res).map((r) => ({ date: String(r.date), sales: round2(Number(r.sales)), orders: Number(r.orders) }));
}

const soldItem = sql`coalesce((i->>'voided')::boolean, false) = false and coalesce(i->>'name', '') <> ''`;

export async function dailyItems(branchId: number, from: string, to: string): Promise<ItemDay[]> {
  const res = await getDb().execute(sql`
    select ${foodicsOrders.businessDate}::text as date, i->>'name' as name, coalesce(sum((i->>'quantity')::float8), 0) as quantity
    from ${foodicsOrders}, jsonb_array_elements(${foodicsOrders.itemsJson}::jsonb) as i
    where ${closedIn(branchId, from, to)} and ${soldItem} group by 1, 2`);
  return rowsOf(res).map((r) => ({ date: String(r.date), name: String(r.name), quantity: Number(r.quantity) }));
}

export async function itemHours(branchId: number, from: string, to: string, timeZone: string) {
  const tz = safeTimeZone(timeZone);
  const res = await getDb().execute(sql`
    select i->>'name' as name, extract(hour from (${foodicsOrders.openedAt} at time zone ${tz}))::int as hour, coalesce(sum((i->>'quantity')::float8), 0) as quantity
    from ${foodicsOrders}, jsonb_array_elements(${foodicsOrders.itemsJson}::jsonb) as i
    where ${closedIn(branchId, from, to)} and ${foodicsOrders.openedAt} is not null and ${soldItem} group by 1, 2`);
  return rowsOf(res).map((r) => ({ name: String(r.name), hour: Number(r.hour), quantity: Number(r.quantity) }));
}

export async function prepComponents(branchId: number): Promise<PrepComponent[]> {
  const [row] = await getDb().select({ raw: financeSettings.prepComponents }).from(financeSettings).where(eq(financeSettings.branchId, branchId));
  try {
    const list = JSON.parse(row?.raw ?? "[]");
    if (!Array.isArray(list)) return [];
    return list.map((x) => ({ name: String(x?.name ?? "").trim(), match: String(x?.match ?? "").trim(), factor: Number(x?.factor) || 0 })).filter((x) => x.name && x.match && x.factor > 0);
  } catch {
    return [];
  }
}

export async function setPrepComponents(branchId: number, items: PrepComponent[]) {
  const raw = JSON.stringify(items);
  await getDb()
    .insert(financeSettings)
    .values({ branchId, prepComponents: raw })
    .onConflictDoUpdate({ target: financeSettings.branchId, set: { prepComponents: raw, updatedAt: new Date() } });
}

/** خطة تحضير يوم بعينه من آخر 60 يوماً قبله. */
export async function prepPlan(branchId: number, target: string, timeZone: string) {
  const from = addDays(target, -62);
  const to = addDays(target, -1);
  const [items, daySales, hours, saved] = await Promise.all([dailyItems(branchId, from, to), dailySales(branchId, from, to), itemHours(branchId, addDays(target, -30), to, timeZone), prepComponents(branchId)]);
  const plan = buildPrepPlan({ target, openDates: daySales.map((d) => d.date), items, itemHours: hours, daySales, components: saved.length ? saved : DEFAULT_COMPONENTS });
  return { ...plan, savedComponents: saved, usingDefaults: !saved.length, itemNames: [...new Set(items.map((i) => i.name))].sort((a, b) => a.localeCompare(b, "ar")) };
}

/** نص الخطة لواتساب، مقسّماً رسائل لا تتجاوز حد الرسالة الواحدة. */
export function prepPlanMessages(plan: ReturnType<typeof buildPrepPlan>, branchName: string, limit = 3200): string[] {
  const n = (v: number) => Math.round(v).toLocaleString("en-US");
  const head = [`*خطة تحضير يوم ${plan.weekday} ${plan.target}*`, branchName ? `الفرع: ${branchName}` : "", `المبيعات المتوقعة: ${n(plan.expected.sales)} ريال (${n(plan.expected.orders)} طلباً تقريباً)`].filter(Boolean);
  const lines: string[] = [];
  if (plan.components.length) {
    lines.push("", "*المكوّنات الرئيسية*");
    for (const c of plan.components) lines.push(`• ${c.name}: *${n(c.prepare)}*`);
  }
  lines.push("", "*حضّر لكل صنف*");
  plan.items.forEach((i, k) => {
    const trend = i.trend === "up" ? ` ▲ يزيد ${Math.abs(i.trendPct)}٪` : i.trend === "down" ? ` ▼ ينقص ${Math.abs(i.trendPct)}٪` : "";
    const peak = i.peakHours.length ? ` — الذروة ${i.peakHours.join(" و")}` : "";
    lines.push(`${k + 1}) ${i.name}: *${n(i.prepare)}*${trend}${peak}`);
  });
  if (!plan.items.length) lines.push("لا مبيعات أصناف محفوظة قبل هذا اليوم.");
  lines.push("", `الكمية = متوسط ${plan.weekday} وآخر 7 أيام و30 يوماً + هامش ${Math.round(plan.basis.buffer * 100)}٪. اكتب المحضَّر فعلاً والمتبقي آخر اليوم.`);

  const messages: string[] = [];
  let current = head.join("\n");
  for (const line of lines) {
    if (current.length + line.length + 1 > limit) {
      messages.push(current);
      current = `*تابع خطة تحضير ${plan.target}*`;
    }
    current += `\n${line}`;
  }
  messages.push(current);
  return messages;
}
