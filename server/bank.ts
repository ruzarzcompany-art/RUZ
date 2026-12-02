/**
 * البنك والمطابقة.
 *
 * كشف البنك يُقرأ في المتصفح ويصل هنا صفوفاً (تاريخ، وصف، دائن، مدين، رصيد).
 * لكل حركة تُستخرج «الجهة» من الوصف، ثم تُوزَّع بقاعدة يثبّتها المالك مرة
 * واحدة (bank_rules)، أو باقتراح آلي يبقى «بانتظار التثبيت» حتى يؤكّده.
 *
 * المطابقة:
 *   - الإيداعات ↔ مستحقات فوديكس لكل طريقة دفع (فودكس باي، الشبكة، التطبيقات)
 *     مع مهلة وصول بالأيام (مبيعات اليوم تصل بعد يوم مثلاً).
 *   - المسحوبات ↔ مشتريات الموردين (مشتريات فوديكس + استلام البضاعة غير النقدي).
 *   - سداد البطاقة الائتمانية والعهد ↔ فواتير الموردين التي لم تُدفع من البنك.
 *
 * التوجيه: لكل جهة «اسم مطابق» يُختار من أسماء الفواتير (أو يُترك فارغاً عمداً)،
 * ولأي حركة بعينها توجيه يدوي يغلب قاعدة جهتها (override_category/override_name).
 */

import { and, asc, eq, gte, lte, ne, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { bankRules, bankTransactions, foodicsStockDocs, purchaseReceipts } from "../db/schema.js";
import { foodicsDaySales } from "./foodics.js";
import { clampFrom, financeStartDate } from "./financeStart.js";

const round2 = (n: number) => Math.round(n * 100) / 100;

export const BANK_CATEGORIES: Record<string, string> = {
  sales_provider: "مبيعات (شبكة / تطبيق)",
  supplier: "مورد / مشتريات",
  salaries: "رواتب",
  government: "رسوم حكومية وتأمينات",
  utilities: "كهرباء وماء واتصالات",
  bank_fees: "رسوم وضريبة بنكية",
  credit_card: "سداد بطاقة ائتمانية",
  custody: "عهدة (بطاقة / موظف)",
  owner: "سحب / إيداع المالك",
  operating_expenses: "مصروفات عمل",
  subscriptions: "اشتراكات وبرامج",
  other_income: "إيراد آخر",
  other: "أخرى",
};

export type BankRowInput = { date: string; description: string; credit: number; debit: number; balance: number | null };

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
export const norm = (s: string) =>
  squash(s)
    .toLowerCase()
    .replace(/[إأآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي");

/** يستخرج الجهة ونوع الحركة ومرجعها من وصف كشف البنك. */
export function parseDescription(raw: string) {
  const d = squash(raw);
  const kind = d.split(" ").slice(0, 3).join(" ");
  const ref = d.match(/مرجع العملية\s*([0-9A-Z]{6,})/)?.[1] ?? d.match(/مرجع سداد\s*(\d+)/)?.[1] ?? "";
  let cp = "";
  if (/^(رسوم|ضريبة)/.test(d) && !/رواتب/.test(d)) cp = "رسوم وضريبة بنكية";
  else if (/^(تحويل رواتب|رسوم تمرير خدمة رواتب)/.test(d)) cp = "رواتب";
  else if (/^سداد بطاقة ائتمانية/.test(d)) cp = "سداد بطاقة ائتمانية";
  else if (/اسم المفوتر/.test(d)) cp = squash(d.match(/اسم المفوتر\s+(.+?)\s+الفاتورة/)?.[1] ?? "سداد");
  else {
    const before = d.match(/(?:واردة|صادرة)\s+(.+?)\s+(?:المحول|المستفيد|المرسل)\s/);
    const after = d.match(/(?:المحول|المستفيد|المرسل)\s+(.+?)\s+(?:من|الى|إلى)\s/);
    if (before && !/^(المحول|المستفيد|المرسل)/.test(before[1])) cp = before[1];
    else if (after) cp = after[1];
    else cp = kind;
  }
  return { kind, counterparty: squash(cp).slice(0, 120), reference: ref };
}

/** اقتراح آلي للبند حين لا توجد قاعدة مثبّتة. */
export function suggestRule(counterparty: string, description: string, isCredit: boolean) {
  const c = norm(counterparty);
  const d = norm(description);
  const has = (...words: string[]) => words.some((w) => c.includes(norm(w)) || d.includes(norm(w)));
  if (counterparty === "رسوم وضريبة بنكية") return { category: "bank_fees", mappedName: "", lagDays: 0 };
  if (counterparty === "رواتب") return { category: "salaries", mappedName: "", lagDays: 0 };
  if (counterparty === "سداد بطاقة ائتمانية") return { category: "credit_card", mappedName: "", lagDays: 0 };
  if (has("hunger", "hanqar", "هنقر")) return { category: "sales_provider", mappedName: "hungerstation", lagDays: 0 };
  if (has("keeta", "كيتا")) return { category: "sales_provider", mappedName: "keeta", lagDays: 0 };
  if (has("jahez", "جاهز")) return { category: "sales_provider", mappedName: "jahez", lagDays: 0 };
  if (has("toyou", "تويو")) return { category: "sales_provider", mappedName: "toyou", lagDays: 0 };
  if (has("افضل الطهاه", "chefz")) return { category: "sales_provider", mappedName: "the chefz", lagDays: 0 };
  if (has("اللون الرقمي", "foodics")) return { category: "sales_provider", mappedName: "Card foodics pay", lagDays: 1 };
  if (has("ايداع وحفظ اموال", "geidea", "جيديا")) return { category: "sales_provider", mappedName: "Card", lagDays: 1 };
  if (has("تامينات", "وزاره", "تجديد اقامه", "moi", "مقيم", "قوي", "بلدي", "جوازات", "زكاه")) return { category: "government", mappedName: "", lagDays: 0 };
  if (has("جوباي", "foodics subscription")) return { category: "subscriptions", mappedName: "", lagDays: 0 };
  if (has("كهرباء", "مياه", "stc", "موبايلي", "زين", "جوباي", "اتصالات")) return { category: "utilities", mappedName: "", lagDays: 0 };
  if (has("small medium enterprises", "منشات")) return { category: "other_income", mappedName: "", lagDays: 0 };
  return isCredit ? { category: "other_income", mappedName: "", lagDays: 0 } : { category: "supplier", mappedName: counterparty, lagDays: 0 };
}

/** كلمات عامة لا تميّز مورداً عن آخر (بعد التوحيد بـ norm). */
const GENERIC_WORDS = new Set(
  ["مؤسسه", "شركه", "مصنع", "التجاريه", "للتجاره", "التجاره", "تجاريه", "المحدوده", "العالميه", "بن", "ابن", "للمواد", "الغذائيه", "est", "co", "company", "trading", "ltd", "llc", "establishment"],
);
const nameTokens = (s: string) =>
  norm(s)
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .split(" ")
    .filter((w) => w.length > 1);

/**
 * أقرب اسم مورد في الفواتير لاسم الجهة في كشف البنك (الكشف يقطع الاسم ويختصره).
 * يُقترح فقط حين يكون الأقرب واضحاً بلا منافس؛ وإلا يُترك الاختيار للمالك.
 */
export function closestName(name: string, candidates: string[]): string {
  const raw = nameTokens(name);
  if (!raw.length) return "";
  const lastRaw = raw[raw.length - 1];
  // آخر كلمة قد تكون مقطوعة («الت» من «التجارية») — تُهمل إن كانت بداية كلمة عامة
  const cutGeneric = [...GENERIC_WORDS].some((g) => g !== lastRaw && g.startsWith(lastRaw));
  const mine = raw.filter((w, i) => !GENERIC_WORDS.has(w) && !(i === raw.length - 1 && cutGeneric));
  if (!mine.length) return "";
  const last = mine[mine.length - 1] === lastRaw ? lastRaw : "";
  let best = "";
  let bestScore = 0;
  let tie = false;
  for (const c of candidates) {
    if (norm(c) === norm(name)) return c;
    const theirs = nameTokens(c).filter((w) => !GENERIC_WORDS.has(w));
    let score = 0;
    for (const w of mine) {
      if (theirs.includes(w)) score += 1;
      else if (w === last && w.length >= 3 && theirs.some((t) => t.startsWith(w))) score += 0.75;
    }
    if (score > bestScore) {
      best = c;
      bestScore = score;
      tie = false;
    } else if (score === bestScore && score > 0) tie = true;
  }
  const enough = bestScore >= 2 || (bestScore >= 0.75 && mine.length === 1) || (bestScore >= 1.75 && mine.length === 2);
  return enough && !tie ? best : "";
}

type RuleRow = { category: string; mappedName: string; lagDays: number };

/**
 * القاعدة السارية على حركة: توجيهها اليدوي إن وُجد، وإلا قاعدة جهتها المثبّتة.
 * null = لا قاعدة مثبّتة ولا توجيه (تبقى على الاقتراح الآلي).
 */
export function txRule(
  tx: { counterparty: string; overrideCategory: string | null; overrideName: string | null },
  rules: Map<string, RuleRow>,
): (RuleRow & { overridden: boolean }) | null {
  const r = rules.get(tx.counterparty);
  if (tx.overrideCategory && tx.overrideCategory in BANK_CATEGORIES) {
    return {
      category: tx.overrideCategory,
      mappedName: tx.overrideName ?? "",
      lagDays: r && r.category === tx.overrideCategory ? r.lagDays : 0,
      overridden: true,
    };
  }
  return r ? { category: r.category, mappedName: r.mappedName, lagDays: r.lagDays, overridden: false } : null;
}

export async function importBankRows(branchId: number, rows: BankRowInput[], employeeId: number | null) {
  const db = getDb();
  let inserted = 0;
  let skipped = 0;
  const values = rows.map((r) => {
    const p = parseDescription(r.description);
    const credit = round2(Math.abs(r.credit || 0));
    const debit = round2(Math.abs(r.debit || 0));
    const fingerprint = [r.date, credit, debit, r.balance ?? "", p.reference || squash(r.description).slice(0, 160)].join("|");
    return {
      branchId,
      txDate: r.date,
      description: squash(r.description).slice(0, 2000),
      credit,
      debit,
      balance: r.balance,
      counterparty: p.counterparty,
      kind: p.kind,
      reference: p.reference,
      fingerprint,
      uploadedByEmployeeId: employeeId,
    };
  });
  for (let i = 0; i < values.length; i += 100) {
    const chunk = values.slice(i, i + 100);
    const res = await db.insert(bankTransactions).values(chunk).onConflictDoNothing().returning({ id: bankTransactions.id });
    inserted += res.length;
    skipped += chunk.length - res.length;
  }
  return { inserted, skipped };
}

function addDays(date: string, days: number) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string) {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 93; d = addDays(d, 1)) out.push(d);
  return out;
}

type Rule = { category: string; mappedName: string; lagDays: number; confirmed: boolean; overridden: boolean };

export async function loadRules(branchId: number) {
  const db = getDb();
  const rows = await db.select().from(bankRules).where(eq(bankRules.branchId, branchId));
  return new Map(rows.map((r) => [r.counterparty, r]));
}

export async function reconcile(branchId: number, fromRaw: string, to: string) {
  const db = getDb();
  const startDate = await financeStartDate(branchId);
  const from = clampFrom(fromRaw, startDate);
  const txs = await db
    .select()
    .from(bankTransactions)
    .where(and(eq(bankTransactions.branchId, branchId), gte(bankTransactions.txDate, from), lte(bankTransactions.txDate, addDays(to, 7))))
    .orderBy(asc(bankTransactions.txDate), asc(bankTransactions.id));
  const rules = await loadRules(branchId);
  /** قاعدة الجهة (بلا التوجيه اليدوي للحركة) — عليها يُبنى جدول «تثبيت الجهات». */
  const baseRuleOf = (t: (typeof txs)[number]): Rule => {
    const r = rules.get(t.counterparty);
    if (r) return { category: r.category, mappedName: r.mappedName, lagDays: r.lagDays, confirmed: true, overridden: false };
    return { ...suggestRule(t.counterparty, t.description, t.credit > 0), confirmed: false, overridden: false };
  };
  /** القاعدة السارية: التوجيه اليدوي للحركة يغلب قاعدة جهتها. */
  const ruleOf = (t: (typeof txs)[number]): Rule => {
    const r = txRule(t, rules);
    return r?.overridden ? { ...r, confirmed: true } : baseRuleOf(t);
  };

  const inPeriod = txs.filter((t) => t.txDate <= to);
  const withRule = inPeriod.map((t) => ({ ...t, rule: ruleOf(t), baseRule: baseRuleOf(t) }));

  // الجهات: صف لكل جهة مع بندها (مثبّت أم مقترح) — منها يثبّت المالك الأسماء
  const parties = new Map<string, { counterparty: string; direction: string; count: number; total: number; rule: Rule }>();
  for (const t of withRule) {
    const key = t.counterparty;
    const p = parties.get(key) ?? { counterparty: key, direction: t.credit > 0 ? "in" : "out", count: 0, total: 0, rule: t.baseRule };
    p.count++;
    p.total = round2(p.total + t.credit - t.debit);
    parties.set(key, p);
  }

  // البنود
  type Direction = { name: string; credit: number; debit: number; count: number };
  const categories = new Map<string, { category: string; label: string; credit: number; debit: number; count: number; directions: Map<string, Direction> }>();
  for (const t of withRule) {
    const c = categories.get(t.rule.category) ?? { category: t.rule.category, label: BANK_CATEGORIES[t.rule.category] ?? t.rule.category, credit: 0, debit: 0, count: 0, directions: new Map<string, Direction>() };
    c.credit = round2(c.credit + t.credit);
    c.debit = round2(c.debit + t.debit);
    c.count++;
    // التوجيه داخل البند (نوع الإيراد، اسم العهدة، نوع المصروف) — للمبيعات والموردين مطابقتهما الخاصة
    if (t.rule.mappedName && t.rule.category !== "sales_provider" && t.rule.category !== "supplier") {
      const d = c.directions.get(norm(t.rule.mappedName)) ?? { name: t.rule.mappedName, credit: 0, debit: 0, count: 0 };
      d.credit = round2(d.credit + t.credit);
      d.debit = round2(d.debit + t.debit);
      d.count++;
      c.directions.set(norm(t.rule.mappedName), d);
    }
    categories.set(t.rule.category, c);
  }

  // ── المبيعات: مستحقات فوديكس ↔ الإيداعات ──
  const days = daysBetween(from, to);
  const salesByDay = new Map<string, Map<string, number>>();
  const methodNames = new Set<string>();
  for (const d of days) {
    const s = await foodicsDaySales(branchId, d);
    const m = new Map<string, number>();
    for (const x of s.methods) {
      if (x.kind === "cash") continue;
      m.set(norm(x.name), (m.get(norm(x.name)) ?? 0) + x.amount);
      methodNames.add(x.name);
    }
    salesByDay.set(d, m);
  }
  const firstSalesDay = days.find((d) => (salesByDay.get(d)?.size ?? 0) > 0) ?? null;

  const providers = new Map<string, { name: string; lagDays: number; senders: Set<string> }>();
  for (const t of withRule) {
    if (t.credit <= 0 || t.rule.category !== "sales_provider" || !t.rule.mappedName) continue;
    const key = norm(t.rule.mappedName);
    const pr = providers.get(key) ?? { name: t.rule.mappedName, lagDays: t.rule.lagDays, senders: new Set<string>() };
    pr.senders.add(t.counterparty);
    providers.set(key, pr);
  }
  // طرق دفع في فوديكس بلا جهة مثبّتة في البنك تظهر أيضاً (مستحق لم يصل)
  for (const name of methodNames) {
    if (!providers.has(norm(name))) providers.set(norm(name), { name, lagDays: 0, senders: new Set() });
  }

  const allWithRule = txs.map((t) => ({ ...t, rule: ruleOf(t) }));
  const sales = [...providers.entries()].map(([key, pr]) => {
    const deposits = allWithRule.filter((t) => t.credit > 0 && t.rule.category === "sales_provider" && norm(t.rule.mappedName) === key);
    const expectedOf = (d: string) => round2(salesByDay.get(d)?.get(key) ?? 0);
    const expected = round2(days.reduce((s, d) => s + expectedOf(d), 0));
    let rowsOut: Array<{ salesDate: string; expected: number; depositDate: string; received: number; difference: number; feeRate: number | null }> = [];
    let received: number;
    if (pr.lagDays > 0) {
      rowsOut = days.map((d) => {
        const depositDate = addDays(d, pr.lagDays);
        const got = round2(deposits.filter((t) => t.txDate === depositDate).reduce((s, t) => s + t.credit, 0));
        const exp = expectedOf(d);
        return {
          salesDate: d,
          expected: exp,
          depositDate,
          received: got,
          difference: round2(got - exp),
          feeRate: exp > 0 && got > 0 ? round2(((exp - got) / exp) * 100) : null,
        };
      });
      received = round2(rowsOut.reduce((s, r) => s + r.received, 0));
    } else {
      received = round2(deposits.filter((t) => t.txDate >= from && t.txDate <= to).reduce((s, t) => s + t.credit, 0));
    }
    return {
      provider: pr.name,
      senders: [...pr.senders],
      lagDays: pr.lagDays,
      expected,
      received,
      difference: round2(received - expected),
      feeRate: expected > 0 && received > 0 ? round2(((expected - received) / expected) * 100) : null,
      deposits: deposits.filter((t) => t.txDate >= from && t.txDate <= to).map((t) => ({ date: t.txDate, amount: t.credit })),
      days: rowsOut,
    };
  });

  // ── المشتريات: فواتير الموردين (بتاريخ الفاتورة) ↔ التحويلات ──
  const docDate = sql<string>`coalesce(${foodicsStockDocs.invoiceDate}, ${foodicsStockDocs.businessDate})`;
  const stockDocs = await db
    .select({ party: foodicsStockDocs.party, supplierName: foodicsStockDocs.supplierName, state: foodicsStockDocs.state, total: foodicsStockDocs.total, date: docDate, reference: foodicsStockDocs.reference, invoiceNumber: foodicsStockDocs.invoiceNumber })
    .from(foodicsStockDocs)
    .where(and(eq(foodicsStockDocs.branchId, branchId), eq(foodicsStockDocs.kind, "purchase"), gte(docDate, from), lte(docDate, to)))
    // اسم المورد وحده: «المورد — أدخله فلان» كان يفصل المورد الواحد عن تحويلاته وعن نفسه
    .then((rows) => rows.filter((r) => r.state !== "cancelled").map((r) => ({ ...r, party: (r.supplierName || r.party.split(" — أدخله ")[0]).trim() })));
  const receipts = await db
    .select({ party: purchaseReceipts.supplier, total: purchaseReceipts.invoiceTotal, paid: purchaseReceipts.paidAmount, method: purchaseReceipts.paymentMethod, date: purchaseReceipts.businessDate, reference: purchaseReceipts.invoiceNumber })
    .from(purchaseReceipts)
    .where(and(eq(purchaseReceipts.branchId, branchId), ne(purchaseReceipts.paymentMethod, "cash"), gte(purchaseReceipts.businessDate, from), lte(purchaseReceipts.businessDate, to)));
  const suppliers = new Map<string, { supplier: string; invoices: number; invoiceCount: number; paid: number; payments: number; unlinked: boolean; sources: Set<string> }>();
  const sup = (name: string) => {
    const key = norm(name);
    const s = suppliers.get(key) ?? { supplier: name, invoices: 0, invoiceCount: 0, paid: 0, payments: 0, unlinked: false, sources: new Set<string>() };
    suppliers.set(key, s);
    return s;
  };
  // سطور التفصيل: كل فاتورة وكل تحويل بتاريخه ومبلغه — للفلترة والطباعة في الشاشة
  const purchaseLines: Array<{ supplier: string; kind: "invoice" | "payment"; date: string; reference: string; amount: number; source: string; unlinked?: boolean }> = [];
  for (const d of stockDocs) {
    if (!d.party) continue;
    const s = sup(d.party);
    s.invoices = round2(s.invoices + d.total);
    s.invoiceCount++;
    s.sources.add("مشتريات فوديكس");
    purchaseLines.push({ supplier: s.supplier, kind: "invoice", date: d.date ?? "", reference: [d.reference, d.invoiceNumber ? `فاتورة ${d.invoiceNumber}` : ""].filter(Boolean).join(" · "), amount: round2(d.total), source: "مشتريات فوديكس" });
  }
  for (const r of receipts) {
    if (!r.party) continue;
    const s = sup(r.party);
    s.invoices = round2(s.invoices + r.total);
    s.invoiceCount++;
    s.sources.add("استلام البضاعة");
    purchaseLines.push({ supplier: s.supplier, kind: "invoice", date: r.date ?? "", reference: r.reference ?? "", amount: round2(r.total), source: "استلام البضاعة" });
  }
  for (const t of withRule) {
    if (t.debit <= 0 || t.rule.category !== "supplier") continue;
    // اسم مطابق فارغ في قاعدة مثبّتة = «دفعة بلا فاتورة» عمداً، فلا تُعدّ خللاً
    const unlinked = t.rule.confirmed && !t.rule.mappedName;
    const s = sup(t.rule.mappedName || t.counterparty);
    s.paid = round2(s.paid + t.debit);
    s.payments++;
    if (unlinked) s.unlinked = true;
    purchaseLines.push({ supplier: s.supplier, kind: "payment", date: t.txDate, reference: t.reference || t.kind, amount: round2(t.debit), source: "تحويل بنكي", unlinked });
  }
  purchaseLines.sort((a, b) => b.date.localeCompare(a.date) || a.supplier.localeCompare(b.supplier, "ar"));
  const purchases = [...suppliers.values()]
    .map((s) => ({ ...s, sources: [...s.sources], difference: round2(s.paid - s.invoices) }))
    .sort((a, b) => Math.max(b.invoices, b.paid) - Math.max(a.invoices, a.paid));

  const credits = round2(inPeriod.reduce((s, t) => s + t.credit, 0));
  const debits = round2(inPeriod.reduce((s, t) => s + t.debit, 0));
  // أسماء الموردين كما في الفواتير (كل الفترات) — منها يختار المالك «الاسم المطابق»
  const everDocs = await db
    .selectDistinct({ party: foodicsStockDocs.party, supplierName: foodicsStockDocs.supplierName })
    .from(foodicsStockDocs)
    .where(and(eq(foodicsStockDocs.branchId, branchId), eq(foodicsStockDocs.kind, "purchase"), ne(foodicsStockDocs.state, "cancelled")));
  const everReceipts = await db.selectDistinct({ party: purchaseReceipts.supplier }).from(purchaseReceipts).where(eq(purchaseReceipts.branchId, branchId));
  const nameByKey = new Map<string, string>();
  for (const n of [
    ...stockDocs.map((d) => d.party),
    ...receipts.map((r) => r.party),
    ...everDocs.map((d) => (d.supplierName || d.party.split(" — أدخله ")[0]).trim()),
    ...everReceipts.map((r) => (r.party ?? "").trim()),
  ]) {
    if (n && !nameByKey.has(norm(n))) nameByKey.set(norm(n), n);
  }
  const supplierNames = [...nameByKey.values()].sort((a, b) => a.localeCompare(b, "ar"));
  const partyRows = [...parties.values()].map((p) => {
    if (p.rule.category !== "supplier") return { ...p, nameFound: true, suggestedName: "" };
    const nameFound = !p.rule.mappedName || nameByKey.has(norm(p.rule.mappedName));
    const suggestedName = nameFound ? "" : closestName(p.counterparty, supplierNames) || closestName(p.rule.mappedName, supplierNames);
    return { ...p, nameFound, suggestedName };
  });

  // ── العهد وسداد البطاقة الائتمانية ↔ فواتير لم تُدفع من البنك ──
  const custodyAccounts = new Map<string, { name: string; category: string; funded: number; returned: number; count: number }>();
  for (const t of withRule) {
    if (t.rule.category !== "credit_card" && t.rule.category !== "custody") continue;
    const name = t.rule.mappedName || (t.rule.category === "credit_card" ? "البطاقة الائتمانية" : t.counterparty);
    const a = custodyAccounts.get(norm(name)) ?? { name, category: t.rule.category, funded: 0, returned: 0, count: 0 };
    a.funded = round2(a.funded + t.debit);
    a.returned = round2(a.returned + t.credit);
    a.count++;
    custodyAccounts.set(norm(name), a);
  }
  const unpaidSuppliers = purchases.filter((s) => s.invoiceCount > 0 && s.payments === 0).map((s) => ({ supplier: s.supplier, invoices: s.invoices, invoiceCount: s.invoiceCount }));
  const custodyFunded = round2([...custodyAccounts.values()].reduce((a, x) => a + x.funded - x.returned, 0));
  const unpaidTotal = round2(unpaidSuppliers.reduce((a, x) => a + x.invoices, 0));

  // توجيهات سبق استعمالها لكل بند — تُقترح عند الكتابة
  const directionNames: Record<string, string[]> = {};
  const addDirection = (category: string, name: string) => {
    if (!name || category === "sales_provider" || category === "supplier") return;
    const list = (directionNames[category] ??= []);
    if (!list.some((x) => norm(x) === norm(name))) list.push(name);
  };
  for (const r of rules.values()) addDirection(r.category, r.mappedName);
  for (const t of withRule) addDirection(t.rule.category, t.rule.mappedName);

  return {
    from,
    to,
    startDate,
    firstSalesDay,
    totals: {
      transactions: inPeriod.length,
      credits,
      debits,
      closingBalance: inPeriod.length ? inPeriod[inPeriod.length - 1].balance : null,
      unconfirmed: [...parties.values()].filter((p) => !p.rule.confirmed).length,
    },
    parties: partyRows.sort((a, b) => Number(a.rule.confirmed) - Number(b.rule.confirmed) || Math.abs(b.total) - Math.abs(a.total)),
    categories: [...categories.values()]
      .map((c) => ({ ...c, directions: [...c.directions.values()].sort((a, b) => b.credit + b.debit - (a.credit + a.debit)) }))
      .sort((a, b) => b.credit + b.debit - (a.credit + a.debit)),
    custody: {
      accounts: [...custodyAccounts.values()].sort((a, b) => b.funded - a.funded),
      funded: custodyFunded,
      unpaidSuppliers,
      unpaidTotal,
      difference: round2(custodyFunded - unpaidTotal),
    },
    directionNames,
    sales: sales.sort((a, b) => b.expected + b.received - (a.expected + a.received)),
    purchases,
    purchaseLines,
    methodNames: [...methodNames].sort(),
    supplierNames,
    transactions: withRule.map((t) => ({
      id: t.id,
      date: t.txDate,
      counterparty: t.counterparty,
      kind: t.kind,
      credit: t.credit,
      debit: t.debit,
      balance: t.balance,
      category: t.rule.category,
      categoryLabel: BANK_CATEGORIES[t.rule.category] ?? t.rule.category,
      mappedName: t.rule.mappedName,
      confirmed: t.rule.confirmed,
      overridden: t.rule.overridden,
      description: t.description,
    })),
  };
}

export async function saveRules(
  branchId: number,
  items: Array<{ counterparty: string; category: string; mappedName: string; lagDays: number }>,
) {
  const db = getDb();
  let saved = 0;
  for (const it of items) {
    if (!it.counterparty || !(it.category in BANK_CATEGORIES)) continue;
    await db
      .insert(bankRules)
      .values({ branchId, counterparty: it.counterparty, category: it.category, mappedName: it.mappedName, lagDays: it.lagDays })
      .onConflictDoUpdate({
        target: [bankRules.branchId, bankRules.counterparty],
        set: { category: it.category, mappedName: it.mappedName, lagDays: it.lagDays, updatedAt: new Date() },
      });
    saved++;
  }
  return saved;
}

/**
 * توجيه حركة واحدة لبند/اسم غير قاعدة جهتها (category = null يعيدها لقاعدة الجهة).
 * يعيد false إن لم تكن الحركة لهذا الفرع.
 */
export async function setTransactionDirection(branchId: number, id: number, category: string | null, name: string) {
  if (category !== null && !(category in BANK_CATEGORIES)) return false;
  const db = getDb();
  const rows = await db
    .update(bankTransactions)
    .set({ overrideCategory: category, overrideName: category === null ? null : name })
    .where(and(eq(bankTransactions.branchId, branchId), eq(bankTransactions.id, id)))
    .returning({ id: bankTransactions.id });
  return rows.length > 0;
}

export async function deleteTransactions(branchId: number, from: string, to: string) {
  const db = getDb();
  const rows = await db
    .delete(bankTransactions)
    .where(and(eq(bankTransactions.branchId, branchId), gte(bankTransactions.txDate, from), lte(bankTransactions.txDate, to)))
    .returning({ id: bankTransactions.id });
  return rows.length;
}

