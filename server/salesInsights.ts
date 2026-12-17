/**
 * تحليل المبيعات من فواتير فوديكس المحفوظة: نصائح التقرير الشهري، وخطة تحضير اليوم التالي.
 *
 * النصائح: مبيعات التعادل اليومية، ساعات العمل (آخر ساعة قوية = مدّد، أول ساعة ضعيفة = أخّر)،
 * الذروة، أقوى وأضعف أيام الأسبوع، وأثر نزول نسبة المشتريات.
 *
 * خطة التحضير: لكل صنف مبيع (باسمه العربي) كميته في آخر يوم مكتمل، ومتوسط 7 أيام، ومتوسط اليوم
 * نفسه من الأسبوع (آخر 4)، ومتوسط 30 يوماً — و«المطلوب تحضيره» = متوسط اليوم نفسه × زخم الأسبوع
 * + هامش أمان. والمواد الخام (دجاج، أرز…) من استهلاكها الفعلي حسب وصفات فوديكس. اليوم الجاري
 * لا يدخل في الحساب لأنه لم يكتمل.
 * الدوال buildAdvice و buildPrepPlan صِرفة بلا قاعدة بيانات.
 */

import { and, eq, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { financeSettings, foodicsOrders, inventoryItems, inventoryMovements } from "../db/schema.js";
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

export type ItemDay = { date: string; name: string; sku?: string; quantity: number };
export type MaterialDay = { date: string; name: string; unit: string; quantity: number; cost: number };
export type PrepComponent = { name: string; match: string; factor: number };
/** يعيد الاسم العربي للصنف المبيع (من قائمة منتجات فوديكس) أو الاسم نفسه إن لم يُعرف. */
export type Rename = (sku: string, name: string) => string;

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const COUNTED_UNIT = /حب|قطع|عدد|علب|piece|pcs?\b|unit/i;

/** كمية المادة مقرَّبة للأعلى بما يناسب وحدتها: الحبة عدداً صحيحاً، والكيلو بنصف أو عُشر. */
export function roundUpForUnit(value: number, unit: string) {
  if (!(value > 0)) return 0;
  const step = COUNTED_UNIT.test(unit) || value >= 10 ? 1 : value >= 2 ? 0.5 : value >= 0.2 ? 0.1 : 0.01;
  return Math.round(Math.ceil(value / step - 1e-9) * step * 100) / 100;
}

export function buildPrepPlan(input: {
  target: string;
  /** يوم العمل الجاري: لم يكتمل بعد فلا يدخل في المتوسطات. */
  today?: string;
  openDates: string[];
  items: ItemDay[];
  itemHours: Array<{ name: string; sku?: string; hour: number; quantity: number }>;
  daySales: DayStat[];
  components: PrepComponent[];
  /** استهلاك المواد الخام يومياً حسب وصفات فوديكس */
  materials?: MaterialDay[];
  rename?: Rename;
  buffer?: number;
}) {
  const { target } = input;
  const buffer = input.buffer ?? 0.1;
  const rename: Rename = input.rename ?? ((_sku, name) => name);
  // اليوم الجاري ناقص (مبيعات ساعات فقط): إدخاله ينزّل متوسط 7 أيام ويُظهر كل صنف «ينقص».
  const before = input.today && input.today < target ? input.today : target;
  const open = [...new Set(input.openDates)].filter((d) => d < before).sort();
  const weekday = weekdayOf(target);
  const lastMonthDate = (() => {
    const d = new Date(`${target}T12:00:00Z`);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 1);
    const max = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, max));
    return d.toISOString().slice(0, 10);
  })();

  const windows = (dates: string[]) => ({ yesterday: dates[dates.length - 1] ?? null, last7: dates.slice(-7), last30: dates.slice(-30), sameWeekday: dates.filter((d) => weekdayOf(d) === weekday).slice(-4) });
  const w = windows(open);

  // زخم الأسبوع: مبيعات آخر 7 أيام مقابل متوسط آخر 28 يوماً (كل منهما يحوي أيام الأسبوع كلها
  // فلا يتأثر بقوة يوم بعينه)، محصوراً بين −15٪ و+15٪ حتى لا يقلب أسبوع شاذ الخطة.
  const salesAt = new Map(input.daySales.map((d) => [d.date, d]));
  const momentum = (() => {
    if (open.length < 21) return 1;
    const recent = mean(open.slice(-7).map((d) => salesAt.get(d)?.sales ?? 0)) ?? 0;
    const base = mean(open.slice(-28).map((d) => salesAt.get(d)?.sales ?? 0)) ?? 0;
    return base > 0 && recent > 0 ? clamp(recent / base, 0.85, 1.15) : 1;
  })();

  /**
   * التوقّع = متوسط اليوم نفسه من الأسبوع (آخر 4) × زخم الأسبوع. الجمعة تُقاس بالجمعات لا
   * بمتوسط أيام الأسبوع كلها. بلا يومين سابقين من اليوم نفسه يُستعمل متوسط 30 يوماً.
   */
  const forecastOf = (at: (date: string) => number, win = w) => {
    const avg = (dates: string[]) => mean(dates.map(at));
    const same = avg(win.sameWeekday);
    const avg7 = avg(win.last7);
    const avg30 = avg(win.last30);
    const base = same !== null && win.sameWeekday.length >= 2 ? same : (avg30 ?? avg7 ?? 0);
    return { value: base * momentum, sameWeekday: same, avg7, avg30 };
  };

  // الأصناف تُجمع بالاسم العربي: الفواتير القديمة والجديدة للصنف نفسه سطر واحد.
  const byItem = new Map<string, { days: Map<string, number>; aliases: Set<string> }>();
  for (const row of input.items) {
    if (!row.name || !(row.quantity > 0)) continue;
    const label = rename(row.sku ?? "", row.name) || row.name;
    const g = byItem.get(label) ?? { days: new Map<string, number>(), aliases: new Set<string>([label]) };
    g.days.set(row.date, (g.days.get(row.date) ?? 0) + row.quantity);
    g.aliases.add(row.name);
    byItem.set(label, g);
  }
  const hoursByItem = new Map<string, Map<number, number>>();
  for (const h of input.itemHours) {
    const label = rename(h.sku ?? "", h.name) || h.name;
    const m = hoursByItem.get(label) ?? new Map<number, number>();
    m.set(h.hour, (m.get(h.hour) ?? 0) + h.quantity);
    hoursByItem.set(label, m);
  }

  const items = [...byItem.entries()]
    .map(([name, g]) => {
      const at = (date: string) => g.days.get(date) ?? 0;
      const f = forecastOf(at);
      // أقوى يوم في الأسبوع لهذا الصنف (آخر 30 يوم عمل)
      const perWeekday = new Map<number, number[]>();
      for (const d of w.last30) perWeekday.set(weekdayOf(d), [...(perWeekday.get(weekdayOf(d)) ?? []), at(d)]);
      const ranked = [...perWeekday.entries()].map(([wd, v]) => ({ w: wd, avg: mean(v) ?? 0 })).sort((x, y) => y.avg - x.avg);
      const hours = [...(hoursByItem.get(name) ?? new Map<number, number>()).entries()].map(([hour, quantity]) => ({ hour, quantity })).sort((x, y) => y.quantity - x.quantity);
      const hourTotal = hours.reduce((s, h) => s + h.quantity, 0);
      // الاتجاه للأصناف ذات الحجم فقط: صنف يبيع 2 في اليوم نسبته المئوية ضجيج لا معلومة.
      const trend = f.avg7 !== null && f.avg30 !== null && f.avg30 >= 5 ? (f.avg7 - f.avg30) / f.avg30 : 0;
      return {
        name,
        aliases: [...g.aliases],
        yesterday: w.yesterday ? at(w.yesterday) : null,
        avg7: f.avg7 === null ? null : round1(f.avg7),
        sameWeekday: f.sameWeekday === null ? null : round1(f.sameWeekday),
        avg30: f.avg30 === null ? null : round1(f.avg30),
        lastMonth: open.includes(lastMonthDate) ? at(lastMonthDate) : null,
        forecast: round1(f.value),
        prepare: Math.ceil(f.value * (1 + buffer) - 1e-9),
        trend: trend > 0.15 ? "up" : trend < -0.15 ? "down" : "flat",
        trendPct: Math.round(trend * 100),
        bestWeekday: ranked.length >= 5 && ranked[0].avg > (f.avg30 ?? 0) * 1.15 ? WEEKDAYS[ranked[0].w] : "",
        peakHours: hourTotal > 0 ? hours.slice(0, 2).filter((h) => h.quantity >= hourTotal * 0.1).sort((x, y) => businessOrder(x.hour) - businessOrder(y.hour)).map((h) => hourLabel(h.hour)) : [],
      };
    })
    .filter((i) => i.prepare >= 1)
    .sort((a, b) => b.forecast - a.forecast);

  const sales = forecastOf((d) => salesAt.get(d)?.sales ?? 0);
  const orders = forecastOf((d) => salesAt.get(d)?.orders ?? 0);

  // المواد الخام: استهلاكها الفعلي حسب وصفات فوديكس في آخر 7 أيام لكل ريال مبيعات × مبيعات
  // اليوم المتوقعة. آخر 7 أيام فقط لأن الوصفات تُعدَّل: متوسط أقدم يخلط وصفة قديمة بجديدة،
  // والمادة التي أُلغيت من الوصفات تختفي وحدها. أيام المادة تبدأ من أول ظهور لها.
  const byMaterial = new Map<string, { name: string; unit: string; days: Map<string, number>; cost: Map<string, number> }>();
  const materialDates = new Set<string>();
  for (const row of input.materials ?? []) {
    if (!row.name || !(row.quantity > 0)) continue;
    materialDates.add(row.date);
    const key = `${row.name}|${row.unit}`;
    const g = byMaterial.get(key) ?? { name: row.name, unit: row.unit, days: new Map<string, number>(), cost: new Map<string, number>() };
    g.days.set(row.date, (g.days.get(row.date) ?? 0) + row.quantity);
    g.cost.set(row.date, (g.cost.get(row.date) ?? 0) + row.cost);
    byMaterial.set(key, g);
  }
  const mw = windows(open.filter((d) => materialDates.has(d)));
  const sum = (values: number[]) => values.reduce((x, y) => x + y, 0);
  const materials = [...byMaterial.values()]
    .map((g) => {
      const first = [...g.days.keys()].sort()[0];
      const days = mw.last7.filter((d) => d >= first);
      const used = sum(days.map((d) => g.days.get(d) ?? 0));
      const sold = sum(days.map((d) => salesAt.get(d)?.sales ?? 0));
      const forecast = sold > 0 ? (used / sold) * sales.value : days.length ? used / days.length : 0;
      const q = (v: number) => Math.round(v * 100) / 100;
      return {
        name: g.name,
        unit: g.unit,
        yesterday: mw.yesterday ? q(g.days.get(mw.yesterday) ?? 0) : null,
        avg7: days.length ? q(used / days.length) : null,
        forecast: q(forecast),
        prepare: roundUpForUnit(forecast * (1 + buffer), g.unit),
        dailyCost: days.length ? round2(sum(days.map((d) => g.cost.get(d) ?? 0)) / days.length) : 0,
      };
    })
    .filter((m) => m.prepare > 0)
    .sort((a, b) => b.dailyCost - a.dailyCost || b.forecast - a.forecast);

  // مكوّنات يدوية (اختيارية): مجموع (توقّع الصنف × نصيبه من المكوّن)
  const totals = new Map<string, { name: string; forecast: number; sources: string[] }>();
  for (const item of items) {
    for (const c of input.components) {
      if (!c.match || !(c.factor > 0) || !item.aliases.some((a) => norm(a).includes(norm(c.match)))) continue;
      const t = totals.get(c.name) ?? { name: c.name, forecast: 0, sources: [] };
      t.forecast += item.forecast * c.factor;
      t.sources.push(`${item.name} × ${c.factor}`);
      totals.set(c.name, t);
    }
  }
  const components = [...totals.values()].map((t) => ({ name: t.name, forecast: round1(t.forecast), prepare: Math.ceil(t.forecast * (1 + buffer) - 1e-9), sources: t.sources }));

  return {
    target,
    weekday: WEEKDAYS[weekday],
    basis: { yesterday: w.yesterday, days7: w.last7.length, sameWeekdays: w.sameWeekday, days30: w.last30.length, lastMonthDate: open.includes(lastMonthDate) ? lastMonthDate : null, buffer, momentumPct: Math.round((momentum - 1) * 100), materialDays: mw.last7.length },
    expected: { sales: round2(sales.value), orders: Math.round(orders.value), sameWeekdaySales: sales.sameWeekday === null ? null : round2(sales.sameWeekday), avg7Sales: sales.avg7 === null ? null : round2(sales.avg7), avg30Sales: sales.avg30 === null ? null : round2(sales.avg30) },
    components,
    materials,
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
    select ${foodicsOrders.businessDate}::text as date, i->>'name' as name, coalesce(i->>'sku', '') as sku, coalesce(sum((i->>'quantity')::float8), 0) as quantity
    from ${foodicsOrders}, jsonb_array_elements(${foodicsOrders.itemsJson}::jsonb) as i
    where ${closedIn(branchId, from, to)} and ${soldItem} group by 1, 2, 3`);
  return rowsOf(res).map((r) => ({ date: String(r.date), name: String(r.name), sku: String(r.sku ?? ""), quantity: Number(r.quantity) }));
}

export async function itemHours(branchId: number, from: string, to: string, timeZone: string) {
  const tz = safeTimeZone(timeZone);
  const res = await getDb().execute(sql`
    select i->>'name' as name, coalesce(i->>'sku', '') as sku, extract(hour from (${foodicsOrders.openedAt} at time zone ${tz}))::int as hour, coalesce(sum((i->>'quantity')::float8), 0) as quantity
    from ${foodicsOrders}, jsonb_array_elements(${foodicsOrders.itemsJson}::jsonb) as i
    where ${closedIn(branchId, from, to)} and ${foodicsOrders.openedAt} is not null and ${soldItem} group by 1, 2, 3`);
  return rowsOf(res).map((r) => ({ name: String(r.name), sku: String(r.sku ?? ""), hour: Number(r.hour), quantity: Number(r.quantity) }));
}

/** استهلاك المواد الخام يومياً: حركات «استهلاك» المسحوبة من فوديكس حسب وصفات المنتجات. */
export async function dailyMaterials(branchId: number, from: string, to: string): Promise<MaterialDay[]> {
  const res = await getDb().execute(sql`
    select ${inventoryMovements.businessDate}::text as date, ${inventoryItems.name} as name, ${inventoryItems.unit} as unit, coalesce(sum(${inventoryMovements.quantity}), 0) as quantity, coalesce(sum(${inventoryMovements.totalCost}), 0) as cost
    from ${inventoryMovements} join ${inventoryItems} on ${inventoryItems.id} = ${inventoryMovements.itemId}
    where ${inventoryMovements.branchId} = ${branchId} and ${inventoryMovements.reason} = 'consumption' and ${inventoryMovements.movementType} = 'out'
      and ${inventoryMovements.businessDate} >= ${from} and ${inventoryMovements.businessDate} <= ${to}
    group by 1, 2, 3`);
  return rowsOf(res).map((r) => ({ date: String(r.date), name: String(r.name), unit: String(r.unit ?? ""), quantity: Number(r.quantity), cost: Number(r.cost) }));
}

/* أسماء المنتجات العربية من فوديكس: الفواتير المحفوظة تحمل الاسم الثاني (الإنجليزي) إن وُجد. */
const ARABIC = /[\u0600-\u06FF]/;
let namesCache: { at: number; rename: Rename } | null = null;

/** يبني دالة التسمية من قائمة منتجات فوديكس (name / name_localized)، بالرمز ثم بالاسم. */
export function renameFromProducts(products: Array<Record<string, unknown>>): Rename {
  const bySku = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const p of products) {
    const names = [p.name, p.name_localized].map((x) => String(x ?? "").trim()).filter(Boolean);
    const arabic = names.find((n) => ARABIC.test(n));
    if (!arabic) continue;
    const sku = String(p.sku ?? "").trim();
    if (sku) bySku.set(sku, arabic);
    for (const n of names) byName.set(norm(n), arabic);
  }
  return (sku, name) => (ARABIC.test(name) ? name : ((sku && bySku.get(sku)) || byName.get(norm(name)) || name));
}

/** أسماء المنتجات من فوديكس (تُحفظ 6 ساعات في الذاكرة). عند تعذّرها تبقى الأسماء كما هي. */
export async function productRename(): Promise<Rename> {
  if (namesCache && Date.now() - namesCache.at < 6 * 3600_000) return namesCache.rename;
  try {
    const { foodicsCredentials, foodicsList } = await import("./foodics.js");
    if (!(await foodicsCredentials())) return (_s, n) => n;
    const products = await Promise.race([foodicsList("products", { per_page: "50" }, 12), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 9000))]);
    const rename = renameFromProducts(products as Array<Record<string, unknown>>);
    namesCache = { at: Date.now(), rename };
    return rename;
  } catch {
    return (_s, n) => n;
  }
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

/** خطة تحضير يوم بعينه من آخر 60 يوماً مكتملاً قبله (اليوم الجاري `today` لا يدخل). */
export async function prepPlan(branchId: number, target: string, timeZone: string, today?: string) {
  const from = addDays(target, -62);
  const to = addDays(target, -1);
  const [items, daySales, hours, saved, materials, rename] = await Promise.all([dailyItems(branchId, from, to), dailySales(branchId, from, to), itemHours(branchId, addDays(target, -30), to, timeZone), prepComponents(branchId), dailyMaterials(branchId, from, to), productRename()]);
  const plan = buildPrepPlan({ target, today, openDates: daySales.map((d) => d.date), items, itemHours: hours, daySales, components: saved, materials, rename });
  return { ...plan, savedComponents: saved, usingDefaults: !saved.length, itemNames: [...new Set(items.flatMap((i) => [rename(i.sku ?? "", i.name), i.name]))].sort((a, b) => a.localeCompare(b, "ar")) };
}

/** نص الخطة لواتساب، مقسّماً رسائل لا تتجاوز حد الرسالة الواحدة. */
export function prepPlanMessages(plan: ReturnType<typeof buildPrepPlan>, branchName: string, limit = 3200): string[] {
  const n = (v: number) => Math.round(v).toLocaleString("en-US");
  const head = [`*خطة تحضير يوم ${plan.weekday} ${plan.target}*`, branchName ? `الفرع: ${branchName}` : "", `المبيعات المتوقعة: ${n(plan.expected.sales)} ريال (${n(plan.expected.orders)} طلباً تقريباً)`].filter(Boolean);
  const lines: string[] = [];
  const qty = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (plan.materials.length) {
    lines.push("", "*المواد المطلوبة (حسب وصفات فوديكس)*");
    for (const m of plan.materials.slice(0, 12)) lines.push(`• ${m.name}: *${qty(m.prepare)}* ${m.unit}`);
  }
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
  lines.push("", `الكمية = متوسط ${plan.weekday} في آخر ${plan.basis.sameWeekdays.length} أسابيع + هامش ${Math.round(plan.basis.buffer * 100)}٪. اكتب المحضَّر فعلاً والمتبقي آخر اليوم.`);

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
