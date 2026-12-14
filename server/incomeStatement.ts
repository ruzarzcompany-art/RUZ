/**
 * التقرير الشهري (قائمة الدخل): ربح الشهر من بيانات «سِجل» نفسها.
 *
 *   المبيعات (تقفيلات اليوم، بلا ضريبة)
 * − المشتريات (فواتير فوديكس بتاريخ الفاتورة، قبل الضريبة)
 * − المصاريف كما دُفعت: تحويلات البنك حسب بندها، عمليات البطاقة التي ليست فاتورة مورد،
 *   مصاريف الدرج النقدية، وعمولات الشبكات والتطبيقات
 * − البنود الدورية (إيجار، رخص عمل…): نصيب الشهر الثابت بدل المبلغ المدفوع دفعة واحدة
 *
 * المشتريات هي ما اشتُري في الشهر لا ما استُهلك (فرق المخزون غير محسوب)، والمصاريف
 * بمبالغها المدفوعة. buildStatement دالة صِرفة بلا قاعدة بيانات.
 */

import { and, asc, eq, gte, lte, ne, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { bankTransactions, cashExpenses, cashierClosings, financeSettings, foodicsStockDocs } from "../db/schema.js";
import { BANK_CATEGORIES, cardAmountGap, loadRules, norm, reconcileCard, suggestRule, txRule, vatExemptSuppliers } from "./bank.js";
import { financeStartDate } from "./financeStart.js";
import { closingExpenseLines, monthlySummaryFor } from "./routes/finance.js";
import { buildAdvice, dailySales, hourlySales, type DayStat, type HourStat } from "./salesInsights.js";

const round2 = (n: number) => Math.round(n * 100) / 100;
const VAT = 0.15;

export type Accrual = { name: string; monthly: number; keywords: string[] };
/** مصروف واحد كما دُفع، من أي مصدر. */
export type ExpenseItem = { group: string; name: string; amount: number; source: "bank" | "card" | "cash"; date: string };

export type StatementInput = {
  month: string;
  days: number;
  sales: { gross: number; cash: number; card: number; delivery: number; discounts: number; refunds: number };
  invoices: Array<{ supplier: string; net: number; vatExempt: boolean }>;
  expenses: ExpenseItem[];
  commissions: number;
  otherIncome: Array<{ name: string; amount: number }>;
  accruals: Accrual[];
  unlinkedPayments: Array<{ name: string; amount: number }>;
  ownerDraws: number;
  cardOpen: { amount: number; count: number };
  bankBalance: number | null;
  cashNet: number;
  /** سلف الموظفين من الدرج: تُسترد من الراتب فليست مصروفاً */
  advances?: Array<{ name: string; amount: number }>;
  /** عدد أيام الشهر، وهل الشهر جارٍ لم يكتمل (تُحسب البنود الدورية بنسبة الأيام المقفلة) */
  daysInMonth?: number;
  partial?: boolean;
  hours?: HourStat[];
  dayStats?: DayStat[];
  /** مصاريف شهر كامل تُحسب بها مبيعات التعادل حين يكون الشهر جارياً (مصاريفه لم تكتمل) */
  fixedMonthlyReference?: number | null;
};

export const GROUP_LABELS: Record<string, string> = {
  salaries: "الرواتب",
  government: "رسوم حكومية وتأمينات",
  utilities: "كهرباء وماء واتصالات",
  operating_expenses: "مصروفات عمل",
  subscriptions: "اشتراكات وبرامج",
  bank_fees: "رسوم بنكية",
  card_no_invoice: "مشتريات بالبطاقة بلا فاتورة",
  cash_drawer: "مصاريف نقدية من الدرج",
  other: "مصاريف أخرى",
  commissions: "عمولات الشبكات والتطبيقات",
};
const GROUP_ORDER = ["salaries", "commissions", "government", "utilities", "operating_expenses", "subscriptions", "card_no_invoice", "cash_drawer", "bank_fees", "other"];

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

export function buildStatement(input: StatementInput) {
  const salesNet = round2(input.sales.gross / (1 + VAT));
  const outputVat = round2(input.sales.gross - salesNet);

  // المشتريات حسب المورد
  const bySupplier = new Map<string, { name: string; net: number; count: number }>();
  let inputVat = 0;
  for (const inv of input.invoices) {
    const s = bySupplier.get(norm(inv.supplier)) ?? { name: inv.supplier, net: 0, count: 0 };
    s.net = round2(s.net + inv.net);
    s.count++;
    bySupplier.set(norm(inv.supplier), s);
    if (!inv.vatExempt) inputVat += inv.net * VAT;
  }
  const purchasesNet = round2(input.invoices.reduce((a, i) => a + i.net, 0));
  const suppliers = [...bySupplier.values()].sort((a, b) => b.net - a.net).map((s) => ({ ...s, share: pct(s.net, purchasesNet) }));

  // البنود الدورية: ما دُفع منها هذا الشهر يخرج من المصاريف ويحلّ محله نصيب الشهر
  const accrualPaid = new Map<string, number>();
  const hits = (item: ExpenseItem) => input.accruals.find((a) => a.keywords.some((k) => k && norm(item.name).includes(norm(k))));
  const kept: ExpenseItem[] = [];
  for (const item of input.expenses) {
    const a = hits(item);
    if (a) accrualPaid.set(a.name, round2((accrualPaid.get(a.name) ?? 0) + item.amount));
    else kept.push(item);
  }
  // شهر جارٍ: نصيب الأيام المقفلة فقط، حتى لا يُحمَّل نصف شهر مبيعات إيجارَ شهر كامل
  const daysInMonth = input.daysInMonth ?? 30;
  const share = input.partial && input.days > 0 ? Math.min(1, input.days / daysInMonth) : 1;
  const accruals = input.accruals.filter((a) => a.monthly > 0).map((a) => ({ name: a.name, monthly: round2(a.monthly * share), full: round2(a.monthly), paid: accrualPaid.get(a.name) ?? 0 }));

  // المصاريف مجمّعة: بند ← أسطر بالاسم
  const groups = new Map<string, Map<string, number>>();
  const add = (group: string, name: string, amount: number) => {
    const g = groups.get(group) ?? new Map<string, number>();
    g.set(name, round2((g.get(name) ?? 0) + amount));
    groups.set(group, g);
  };
  for (const item of kept) add(item.group in GROUP_LABELS ? item.group : "other", item.name || "بلا وصف", item.amount);
  if (input.commissions > 0) add("commissions", "المخصوم من التحويلات المؤكَّدة", input.commissions);
  const groupRows = [...groups.entries()]
    .map(([key, lines]) => ({
      key,
      label: GROUP_LABELS[key] ?? key,
      total: round2([...lines.values()].reduce((a, v) => a + v, 0)),
      lines: [...lines.entries()].map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount),
    }))
    .sort((a, b) => GROUP_ORDER.indexOf(a.key) - GROUP_ORDER.indexOf(b.key));

  const expensesTotal = round2(groupRows.reduce((a, g) => a + g.total, 0));
  const accrualsTotal = round2(accruals.reduce((a, x) => a + x.monthly, 0));
  const grossProfit = round2(salesNet - purchasesNet);
  const operating = round2(grossProfit - expensesTotal - accrualsTotal);
  const otherIncomeTotal = round2(input.otherIncome.reduce((a, x) => a + x.amount, 0));
  const salaries = groupRows.find((g) => g.key === "salaries")?.total ?? 0;
  const nonCash = round2(input.sales.card + input.sales.delivery);

  const fixedMonthly = round2(expensesTotal - (groupRows.find((g) => g.key === "commissions")?.total ?? 0) + accruals.reduce((s, x) => s + x.full, 0));
  const kpis = {
    foodCost: pct(purchasesNet, salesNet),
    payroll: pct(salaries, salesNet),
    commissions: pct(input.commissions, nonCash),
    expenses: pct(round2(expensesTotal + accrualsTotal), salesNet),
    margin: pct(operating, salesNet),
    avgDailySales: input.days > 0 ? round2(input.sales.gross / input.days) : 0,
    topSupplierShare: suppliers[0]?.share ?? null,
  };

  // قراءة الشهر بكلمات
  const f = (n: number) => Math.round(Math.abs(n)).toLocaleString("en-US");
  const notes: Array<{ tone: "good" | "warn" | "bad" | "info"; text: string }> = [];
  if (!input.days) notes.push({ tone: "warn", text: "لا تقفيلات يومية في هذا الشهر — المبيعات صفر." });
  if (input.partial && input.days) notes.push({ tone: "info", text: `الشهر لم يكتمل: الأرقام لـ${input.days} يوماً من ${daysInMonth}. البنود الدورية محسوبة بنسبة هذه الأيام، أما الرواتب والمصاريف فبما دُفع حتى الآن — فالنتيجة تتغيّر حتى آخر الشهر.` });
  notes.push(
    operating >= 0
      ? { tone: "good", text: `الشهر رابح من التشغيل بنحو ${f(operating)} ريال (${kpis.margin ?? 0}٪ من المبيعات).` }
      : { tone: "bad", text: `الشهر خاسر من التشغيل بنحو ${f(operating)} ريال.` },
  );
  if (kpis.foodCost !== null && kpis.foodCost > 38) notes.push({ tone: "bad", text: `المشتريات ${kpis.foodCost}٪ من المبيعات — المعتاد في مطاعم الأرز 30–38٪. كل نقطة تنزل تساوي ${f(salesNet / 100)} ريال.` });
  else if (kpis.foodCost !== null) notes.push({ tone: "good", text: `المشتريات ${kpis.foodCost}٪ من المبيعات — ضمن المعتاد.` });
  if (kpis.topSupplierShare !== null && kpis.topSupplierShare > 40) notes.push({ tone: "warn", text: `${suppliers[0].name} وحده ${kpis.topSupplierShare}٪ من المشتريات — فاوضه على السعر أو جهّز بديلاً.` });
  if (kpis.payroll !== null && kpis.payroll > 30) notes.push({ tone: "warn", text: `الرواتب ${kpis.payroll}٪ من المبيعات — أعلى من المعتاد (20–30٪).` });
  if (kpis.commissions !== null && kpis.commissions > 5) notes.push({ tone: "warn", text: `عمولات الشبكات والتطبيقات ${kpis.commissions}٪ من مبيعاتها (${f(input.commissions)} ريال).` });
  const unlinked = round2(input.unlinkedPayments.reduce((a, x) => a + x.amount, 0));
  if (unlinked > 0) notes.push({ tone: "warn", text: `دفعات بنكية بلا فواتير بمجموع ${f(unlinked)} ريال غير محسوبة في النتيجة — صنّفها من «البنك والمطابقة».` });
  if (input.cardOpen.count) notes.push({ tone: "warn", text: `${input.cardOpen.count} عملية بطاقة بلا فاتورة ولا توجيه (${f(input.cardOpen.amount)} ريال) على عهدة المسؤول عن البطاقة.` });
  for (const a of accruals) if (a.paid > 0) notes.push({ tone: "info", text: `${a.name}: دُفع هذا الشهر ${f(a.paid)} ريال، وحُسب على الشهر نصيبه ${f(a.monthly)} فقط.` });
  const advances = input.advances ?? [];
  const advancesTotal = round2(advances.reduce((s, x) => s + x.amount, 0));
  if (advancesTotal > 0) notes.push({ tone: "info", text: `سلف موظفين من الدرج ${f(advancesTotal)} ريال غير محسوبة مصروفاً — تأكد أنها خُصمت من الرواتب.` });
  const vatDue = round2(outputVat - inputVat);
  if (vatDue > 0) notes.push({ tone: "info", text: `ضريبة القيمة المضافة المستحقة عن الشهر نحو ${f(vatDue)} ريال — أبقها جانباً.` });

  return {
    month: input.month,
    days: input.days,
    sales: { ...input.sales, net: salesNet, vat: outputVat, nonCash },
    purchases: { net: purchasesNet, count: input.invoices.length, suppliers },
    groups: groupRows,
    accruals,
    otherIncome: input.otherIncome,
    totals: { grossProfit, expenses: expensesTotal, accruals: accrualsTotal, operating, otherIncome: otherIncomeTotal, net: round2(operating + otherIncomeTotal) },
    vat: { output: outputVat, input: round2(inputVat), due: vatDue },
    liquidity: { bankBalance: input.bankBalance, cashNet: input.cashNet },
    flags: { unlinkedPayments: input.unlinkedPayments, unlinkedTotal: unlinked, ownerDraws: input.ownerDraws, cardOpen: input.cardOpen, advances, advancesTotal },
    kpis,
    notes,
    partial: Boolean(input.partial),
    daysInMonth,
    fixedMonthly,
    advice: buildAdvice({
      salesNet,
      salesGross: input.sales.gross,
      purchasesNet,
      commissions: input.commissions,
      // مصاريف الشهر الثابتة: كل المصاريف عدا العمولات + البنود الدورية كاملة. الشهر الجاري
      // مصاريفه ناقصة (رواتب وفواتير لم تُدفع بعد) فيُحسب التعادل بمصاريف آخر شهر مكتمل، وإلا لا يُحسب
      fixedMonthly: input.partial ? (input.fixedMonthlyReference ?? 0) : fixedMonthly,
      daysInMonth,
      daysWithSales: input.days,
      discounts: input.sales.discounts,
      deliveryGross: input.sales.delivery,
      hours: input.hours ?? [],
      days: input.dayStats ?? [],
    }),
  };
}

export type Statement = ReturnType<typeof buildStatement>;

/* ── الإعدادات ───────────────────────────────────────────────────── */

export async function reportAccruals(branchId: number): Promise<Accrual[]> {
  const db = getDb();
  const [row] = await db.select({ raw: financeSettings.reportAccruals }).from(financeSettings).where(eq(financeSettings.branchId, branchId));
  try {
    const list = JSON.parse(row?.raw ?? "[]");
    if (!Array.isArray(list)) return [];
    return list
      .map((x) => ({ name: String(x?.name ?? "").trim(), monthly: Number(x?.monthly) || 0, keywords: Array.isArray(x?.keywords) ? x.keywords.map((k: unknown) => String(k).trim()).filter(Boolean) : [] }))
      .filter((x) => x.name);
  } catch {
    return [];
  }
}

export async function setReportAccruals(branchId: number, items: Accrual[]) {
  const db = getDb();
  const raw = JSON.stringify(items);
  await db
    .insert(financeSettings)
    .values({ branchId, reportAccruals: raw })
    .onConflictDoUpdate({ target: financeSettings.branchId, set: { reportAccruals: raw, updatedAt: new Date() } });
}

/* ── جمع أرقام الشهر ─────────────────────────────────────────────── */

const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const isSalary = (label: string) => /رواتب|راتب|salary/i.test(label);
const isAdvance = (label: string) => /سلف/.test(label);

async function monthInput(branchId: number, year: number, month: number, accruals: Accrual[], today: string, timeZone: string): Promise<StatementInput> {
  const db = getDb();
  const monthKey = `${year}-${String(month).padStart(2, "0")}`;
  const from = `${monthKey}-01`;
  const to = lastDayOf(year, month);

  const closings = await db
    .select({ date: cashierClosings.businessDate, total: cashierClosings.totalSales, cash: cashierClosings.cashSales, card: cashierClosings.cardSales, delivery: cashierClosings.deliverySales, discounts: cashierClosings.discounts, refunds: cashierClosings.refunds })
    .from(cashierClosings)
    .where(and(eq(cashierClosings.branchId, branchId), gte(cashierClosings.businessDate, from), lte(cashierClosings.businessDate, to)));
  const sum = <T>(rows: T[], pick: (r: T) => number) => round2(rows.reduce((a, r) => a + (Number(pick(r)) || 0), 0));

  // المشتريات: فواتير فوديكس بتاريخ الفاتورة
  const exempt = await vatExemptSuppliers(branchId);
  const docDate = sql<string>`coalesce(${foodicsStockDocs.invoiceDate}, ${foodicsStockDocs.businessDate})`;
  const docs = await db
    .select({ party: foodicsStockDocs.party, supplierName: foodicsStockDocs.supplierName, total: foodicsStockDocs.total, date: docDate })
    .from(foodicsStockDocs)
    .where(and(eq(foodicsStockDocs.branchId, branchId), eq(foodicsStockDocs.kind, "purchase"), ne(foodicsStockDocs.state, "cancelled"), gte(docDate, addDays(from, -4)), lte(docDate, addDays(to, 4))));
  const named = docs.map((d) => ({ supplier: (d.supplierName || d.party.split(" — أدخله ")[0]).trim(), net: round2(d.total), date: d.date ?? "" })).filter((d) => d.supplier);
  const invoices = named.filter((d) => d.date >= from && d.date <= to).map((d) => ({ supplier: d.supplier, net: d.net, vatExempt: exempt.has(norm(d.supplier)) }));
  const everNames = new Set(
    (await db.selectDistinct({ party: foodicsStockDocs.party, supplierName: foodicsStockDocs.supplierName }).from(foodicsStockDocs).where(and(eq(foodicsStockDocs.branchId, branchId), eq(foodicsStockDocs.kind, "purchase")))).map((d) =>
      norm((d.supplierName || d.party.split(" — أدخله ")[0]).trim()),
    ),
  );

  // البنك (الحساب الأساسي) حسب بند كل حركة
  const rules = await loadRules(branchId);
  const txs = await db
    .select()
    .from(bankTransactions)
    .where(and(eq(bankTransactions.branchId, branchId), eq(bankTransactions.account, "main"), gte(bankTransactions.txDate, from), lte(bankTransactions.txDate, to)))
    .orderBy(asc(bankTransactions.txDate), asc(bankTransactions.id));
  const expenses: ExpenseItem[] = [];
  const otherIncome = new Map<string, number>();
  const unlinked = new Map<string, number>();
  let ownerDraws = 0;
  for (const t of txs) {
    const rule = txRule(t, rules) ?? { ...suggestRule(t.counterparty, t.description, t.credit > 0), overridden: false };
    if (t.credit > 0) {
      if (rule.category === "other_income") otherIncome.set(rule.mappedName || t.counterparty, round2((otherIncome.get(rule.mappedName || t.counterparty) ?? 0) + t.credit));
      continue;
    }
    if (rule.category === "supplier") {
      // مورد له فواتير: تكلفته في المشتريات. دفعة لجهة بلا أي فاتورة: تُعرض للتصنيف ولا تدخل النتيجة
      const name = rule.mappedName || t.counterparty;
      if (!everNames.has(norm(name))) unlinked.set(name, round2((unlinked.get(name) ?? 0) + t.debit));
      continue;
    }
    if (rule.category === "owner") {
      ownerDraws = round2(ownerDraws + t.debit);
      continue;
    }
    if (rule.category === "credit_card" || rule.category === "custody" || rule.category === "sales_provider" || rule.category === "other_income") continue;
    expenses.push({ group: rule.category, name: rule.mappedName || t.counterparty, amount: t.debit, source: "bank", date: t.txDate });
  }

  // البطاقة: ما ليس فاتورة مورد مطابقة
  const card = await reconcileCard(branchId, from, to, rules);
  let cardOpenAmount = 0;
  let cardOpenCount = 0;
  for (const c of card?.charges ?? []) {
    if (c.status === "matched") continue;
    if (c.status === "pending" || c.status === "no_invoice") {
      cardOpenAmount = round2(cardOpenAmount + c.amount);
      cardOpenCount++;
    }
    if (c.category === "supplier") expenses.push({ group: "card_no_invoice", name: c.mappedName || c.merchant, amount: c.amount, source: "card", date: c.date });
    else expenses.push({ group: c.category, name: c.mappedName || c.merchant, amount: c.amount, source: "card", date: c.date });
  }

  // النقد: مصاريف الدرج + سجل المصاريف. ما يطابق فاتورة في فوديكس مشتريات محسوبة فلا يُكرَّر
  const legacy = await db
    .select({ date: cashExpenses.businessDate, label: cashExpenses.description, amount: cashExpenses.amount })
    .from(cashExpenses)
    .where(and(eq(cashExpenses.branchId, branchId), gte(cashExpenses.businessDate, from), lte(cashExpenses.businessDate, to)));
  const cashRows = [...(await closingExpenseLines(branchId, from, to)).map((r) => ({ date: r.businessDate, label: r.label, amount: r.amount })), ...legacy.map((r) => ({ date: r.date, label: r.label, amount: Number(r.amount) || 0 }))];
  const usedInvoice = new Set<number>();
  const advances: Array<{ name: string; amount: number }> = [];
  for (const row of cashRows) {
    if (!(row.amount > 0)) continue;
    if (isAdvance(row.label)) {
      advances.push({ name: row.label.trim(), amount: round2(row.amount) });
      continue;
    }
    const hit = named.findIndex((inv, i) => !usedInvoice.has(i) && cardAmountGap(inv.net, row.amount) !== null && inv.date >= addDays(row.date, -4) && inv.date <= addDays(row.date, 4));
    if (hit >= 0) {
      usedInvoice.add(hit);
      continue;
    }
    expenses.push({ group: isSalary(row.label) ? "salaries" : "cash_drawer", name: isSalary(row.label) ? "رواتب مدفوعة نقداً" : row.label.trim() || "بلا وصف", amount: round2(row.amount), source: "cash", date: row.date });
  }

  const summary = await monthlySummaryFor(branchId, year, month);
  const inMonth = txs.filter((t) => t.balance !== null);
  return {
    month: monthKey,
    days: new Set(closings.map((c) => c.date)).size,
    sales: { gross: sum(closings, (c) => c.total), cash: sum(closings, (c) => c.cash), card: sum(closings, (c) => c.card), delivery: sum(closings, (c) => c.delivery), discounts: sum(closings, (c) => c.discounts), refunds: sum(closings, (c) => c.refunds) },
    invoices,
    expenses,
    commissions: round2(summary.commissionTotal),
    otherIncome: [...otherIncome.entries()].map(([name, amount]) => ({ name, amount })),
    accruals,
    unlinkedPayments: [...unlinked.entries()].map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount),
    ownerDraws,
    cardOpen: { amount: cardOpenAmount, count: cardOpenCount },
    bankBalance: inMonth.length ? inMonth[inMonth.length - 1].balance : null,
    cashNet: summary.netAmount,
    advances,
    daysInMonth: Number(to.slice(8, 10)),
    partial: today >= from && today <= to,
    hours: await hourlySales(branchId, from, to, timeZone),
    dayStats: await dailySales(branchId, from, to),
  };
}

/** تقرير الشهر مع الشهر السابق للمقارنة (إن كان بعد بداية الحسابات). */
export async function incomeStatement(branchId: number, year: number, month: number, today: string, timeZone: string) {
  const accruals = await reportAccruals(branchId);
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const start = await financeStartDate(branchId);
  const prevEnd = lastDayOf(prevYear, prevMonth);
  const previousRaw = !start || prevEnd >= start ? buildStatement(await monthInput(branchId, prevYear, prevMonth, accruals, today, timeZone)) : null;
  const previous = previousRaw && previousRaw.days > 0 ? previousRaw : null;
  const input = await monthInput(branchId, year, month, accruals, today, timeZone);
  const current = buildStatement({ ...input, fixedMonthlyReference: previous && !previous.partial ? previous.fixedMonthly : null });
  return { current, previous, accruals, groupLabels: { ...BANK_CATEGORIES, ...GROUP_LABELS } };
}
