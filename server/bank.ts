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
 * حساب البطاقة الائتمانية (account = card) كشف مستقل لا يدخل أي مطابقة للحساب
 * الأساسي: سداده الوارد يُقابَل بتحويلات «سداد بطاقة ائتمانية» من الحساب الأساسي،
 * ومشترياته تُقابَل بفواتير الموردين فاتورةً فاتورة، وما بقي بلا فاتورة ولا توجيه
 * يبقى على عهدة المسؤول عن البطاقة.
 *
 * التوجيه: لكل جهة «اسم مطابق» يُختار من أسماء الفواتير (أو يُترك فارغاً عمداً)،
 * ولأي حركة بعينها توجيه يدوي يغلب قاعدة جهتها (override_category/override_name).
 */

import { and, asc, eq, gte, lte, ne, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { bankRules, bankTransactions, financeSettings, foodicsStockDocs, purchaseReceipts } from "../db/schema.js";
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

export type BankAccount = "main" | "card";
export const asBankAccount = (v: unknown): BankAccount => (v === "card" ? "card" : "main");
/** اسم الجهة الموحّد لسداد البطاقة كما يظهر في كشف البطاقة نفسه (PAYMENT RECEIVED). */
export const CARD_PAYMENT = "سداد وارد للبطاقة";

/** postDate: تاريخ القيد في كشف البطاقة (يتأخر عن تاريخ الشراء يومين أو ثلاثة). */
export type BankRowInput = { date: string; description: string; credit: number; debit: number; balance: number | null; postDate?: string | null };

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

/** كشف البطاقة: الوصف هو اسم التاجر نفسه، والسداد الوارد سطر «PAYMENT RECEIVED». */
export function parseCardDescription(raw: string) {
  const d = squash(raw);
  if (/^payment received/i.test(d)) return { kind: "سداد وارد", counterparty: CARD_PAYMENT };
  return { kind: "عملية بطاقة", counterparty: d.slice(0, 120) };
}

/** اقتراح بند عملية البطاقة حين لا توجد قاعدة مثبّتة لتاجرها. */
export function suggestCardRule(counterparty: string) {
  if (counterparty === CARD_PAYMENT) return { category: "credit_card", mappedName: "", lagDays: 0 };
  if (/fuel|petrol|mhrwqat|محروقات|وقود/i.test(counterparty)) return { category: "operating_expenses", mappedName: "وقود", lagDays: 0 };
  // اسم التاجر بالإنجليزية والفواتير بالعربية: المورد يُقترح بتطابق المبالغ ثم يثبّته المالك
  return { category: "supplier", mappedName: "", lagDays: 0 };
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

export async function importBankRows(branchId: number, rows: BankRowInput[], employeeId: number | null, account: BankAccount = "main") {
  const db = getDb();
  let inserted = 0;
  let skipped = 0;
  // كشف البطاقة بلا رصيد ولا مرجع: عمليتان متطابقتان في اليوم نفسه تُميَّزان بترتيبهما
  const seen = new Map<string, number>();
  const values = rows.map((r) => {
    const credit = round2(Math.abs(r.credit || 0));
    const debit = round2(Math.abs(r.debit || 0));
    if (account === "card") {
      const p = parseCardDescription(r.description);
      const post = r.postDate ?? "";
      const base = ["card", r.date, credit, debit, post, squash(r.description).slice(0, 160)].join("|");
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return {
        branchId,
        account,
        txDate: r.date,
        description: squash(r.description).slice(0, 2000),
        credit,
        debit,
        balance: null,
        counterparty: p.counterparty,
        kind: p.kind,
        reference: post,
        fingerprint: `${base}|${n}`,
        uploadedByEmployeeId: employeeId,
      };
    }
    const p = parseDescription(r.description);
    const fingerprint = [r.date, credit, debit, r.balance ?? "", p.reference || squash(r.description).slice(0, 160)].join("|");
    return {
      branchId,
      account,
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
    .where(and(eq(bankTransactions.branchId, branchId), eq(bankTransactions.account, "main"), gte(bankTransactions.txDate, from), lte(bankTransactions.txDate, addDays(to, 7))))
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
  // فواتير فوديكس تُسجَّل قبل الضريبة والمدفوع يخرج شاملاً لها: تُقارن الفاتورة + 15٪ إلا لمورد «بلا ضريبة»
  const exempt = await vatExemptSuppliers(branchId);
  const grossOf = (supplier: string, net: number) => (exempt.has(norm(supplier)) ? round2(net) : round2(net * (1 + VAT_RATE)));
  const suppliers = new Map<string, { supplier: string; invoices: number; net: number; invoiceCount: number; paid: number; payments: number; unlinked: boolean; vatExempt: boolean; sources: Set<string> }>();
  const sup = (name: string) => {
    const key = norm(name);
    const s = suppliers.get(key) ?? { supplier: name, invoices: 0, net: 0, invoiceCount: 0, paid: 0, payments: 0, unlinked: false, vatExempt: exempt.has(key), sources: new Set<string>() };
    suppliers.set(key, s);
    return s;
  };
  // سطور التفصيل: كل فاتورة وكل تحويل بتاريخه ومبلغه — للفلترة والطباعة في الشاشة
  /** amount: مبلغ الفاتورة شاملاً الضريبة (ما يُنتظر دفعه) · net: كما هو في فوديكس قبل الضريبة */
  const purchaseLines: Array<{ supplier: string; kind: "invoice" | "payment"; date: string; reference: string; amount: number; net?: number; source: string; unlinked?: boolean }> = [];
  for (const d of stockDocs) {
    if (!d.party) continue;
    const s = sup(d.party);
    const gross = grossOf(s.supplier, d.total);
    s.invoices = round2(s.invoices + gross);
    s.net = round2(s.net + d.total);
    s.invoiceCount++;
    s.sources.add("مشتريات فوديكس");
    purchaseLines.push({ supplier: s.supplier, kind: "invoice", date: d.date ?? "", reference: [d.reference, d.invoiceNumber ? `فاتورة ${d.invoiceNumber}` : ""].filter(Boolean).join(" · "), amount: gross, net: round2(d.total), source: "مشتريات فوديكس" });
  }
  for (const r of receipts) {
    if (!r.party) continue;
    const s = sup(r.party);
    // إجمالي الفاتورة المصوَّرة هو المكتوب عليها (شامل الضريبة) فلا يُزاد
    s.invoices = round2(s.invoices + r.total);
    s.net = round2(s.net + r.total);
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
  // مشتريات البطاقة الائتمانية المثبّت موردها تُحسب سداداً لفواتيره (من العهدة لا من البنك)
  const card = await reconcileCard(branchId, from, to, rules);
  for (const c of card?.charges ?? []) {
    if (c.category !== "supplier" || !c.mappedName) continue;
    const s = sup(c.mappedName);
    s.paid = round2(s.paid + c.amount);
    s.payments++;
    purchaseLines.push({ supplier: s.supplier, kind: "payment", date: c.date, reference: c.merchant, amount: c.amount, source: "البطاقة الائتمانية (عهدة)" });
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
    // كشف البطاقة مرفوع: سدادها يُطابَق في قسم «حساب البطاقة» عمليةً عملية، لا بالمجموع هنا
    if (card && t.rule.category === "credit_card") continue;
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
    card,
    vatRate: VAT_RATE,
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

export async function deleteTransactions(branchId: number, from: string, to: string, account: BankAccount = "main") {
  const db = getDb();
  const rows = await db
    .delete(bankTransactions)
    .where(and(eq(bankTransactions.branchId, branchId), eq(bankTransactions.account, account), gte(bankTransactions.txDate, from), lte(bankTransactions.txDate, to)))
    .returning({ id: bankTransactions.id });
  return rows.length;
}


/* ══ حساب البطاقة الائتمانية (عهدة) ═══════════════════════════════════ */

/** الموردون المعلَّمون «بلا ضريبة» (أسماء موحّدة بـ norm). */
export async function vatExemptSuppliers(branchId: number): Promise<Set<string>> {
  const db = getDb();
  const [row] = await db.select({ list: financeSettings.vatExemptSuppliers }).from(financeSettings).where(eq(financeSettings.branchId, branchId));
  try {
    const list = JSON.parse(row?.list ?? "[]");
    return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string").map(norm) : []);
  } catch {
    return new Set();
  }
}

export async function setVatExempt(branchId: number, supplier: string, isExempt: boolean) {
  const db = getDb();
  const set = await vatExemptSuppliers(branchId);
  if (isExempt) set.add(norm(supplier));
  else set.delete(norm(supplier));
  const list = JSON.stringify([...set].sort());
  await db
    .insert(financeSettings)
    .values({ branchId, vatExemptSuppliers: list })
    .onConflictDoUpdate({ target: financeSettings.branchId, set: { vatExemptSuppliers: list, updatedAt: new Date() } });
}

export async function cardCustodian(branchId: number): Promise<string> {
  const db = getDb();
  const [row] = await db.select({ name: financeSettings.cardCustodian }).from(financeSettings).where(eq(financeSettings.branchId, branchId));
  return row?.name ?? "";
}

export async function setCardCustodian(branchId: number, name: string) {
  const db = getDb();
  await db
    .insert(financeSettings)
    .values({ branchId, cardCustodian: name })
    .onConflictDoUpdate({ target: financeSettings.branchId, set: { cardCustodian: name, updatedAt: new Date() } });
}

const dayGap = (a: string, b: string) => Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 86_400_000);

export type CardInvoice = { supplier: string; date: string; amount: number; reference: string; source: string };
export type CardCharge = { id: number; date: string; postDate: string; supplierKey: string; amount: number };

/** فرق المبلغ المقبول بين عملية البطاقة وفاتورتها (كسور التقريب). */
const AMOUNT_TOLERANCE = 0.05;
/** ضريبة القيمة المضافة: فواتير فوديكس تُسجَّل قبل الضريبة والبطاقة تُخصم شاملةً لها. */
const VAT_RATE = 0.15;

/**
 * هل يساوي مبلغ الفاتورة (أو مجموع فاتورتين) المخصوم من البطاقة؟ يعيد الفرق، أو null إن لم يطابق.
 * يُقبل المبلغ نفسه، أو المبلغ + 15٪ ضريبة مع هامش تقريب (ريال واحد أو 0.2٪ من المخصوم).
 */
export function cardAmountGap(invoiceAmount: number, charged: number): number | null {
  const plain = Math.abs(invoiceAmount - charged);
  if (plain <= AMOUNT_TOLERANCE) return plain;
  const withVat = Math.abs(invoiceAmount * (1 + VAT_RATE) - charged);
  return withVat <= Math.max(1, charged * 0.002) ? withVat : null;
}
/** الفاتورة قد تسبق الشراء بالبطاقة أو تُسجَّل بعده بأيام قليلة. */
const inWindow = (invoiceDate: string, c: { date: string; postDate: string }) =>
  invoiceDate >= addDays(c.date, -4) && invoiceDate <= addDays(c.postDate || c.date, 2);

/**
 * يقابل عمليات البطاقة بفواتير موردها: المبلغ نفسه (أو + 15٪ ضريبة) وأقرب تاريخ، وكل فاتورة لعملية واحدة.
 * ثم عملية واحدة سدّدت فاتورتين (مجموعهما = مبلغ العملية). دالة صِرفة بلا قاعدة بيانات.
 */
export function matchCardCharges(charges: CardCharge[], invoices: CardInvoice[]) {
  const used = new Set<number>();
  const result = new Map<number, CardInvoice[]>();
  const pairs: Array<{ c: CardCharge; i: number; gap: number; off: number }> = [];
  for (const c of charges) {
    invoices.forEach((inv, i) => {
      if (norm(inv.supplier) !== c.supplierKey || !inWindow(inv.date, c)) return;
      const off = cardAmountGap(inv.amount, c.amount);
      if (off === null) return;
      pairs.push({ c, i, gap: Math.abs(dayGap(inv.date, c.date)), off });
    });
  }
  pairs.sort((a, b) => a.gap - b.gap || a.off - b.off || a.c.date.localeCompare(b.c.date) || a.c.id - b.c.id);
  for (const p of pairs) {
    if (used.has(p.i) || result.has(p.c.id)) continue;
    used.add(p.i);
    result.set(p.c.id, [invoices[p.i]]);
  }
  for (const c of charges) {
    if (result.has(c.id)) continue;
    const free = invoices.map((inv, i) => ({ inv, i })).filter((x) => !used.has(x.i) && norm(x.inv.supplier) === c.supplierKey && inWindow(x.inv.date, c));
    search: for (let a = 0; a < free.length; a++) {
      for (let b = a + 1; b < free.length; b++) {
        if (cardAmountGap(free[a].inv.amount + free[b].inv.amount, c.amount) === null) continue;
        used.add(free[a].i);
        used.add(free[b].i);
        result.set(c.id, [free[a].inv, free[b].inv]);
        break search;
      }
    }
  }
  return { result, used };
}

/** المورد الذي تطابق فواتيرُه مبالغَ عمليات هذا التاجر — يُقترح فقط إن كان واضحاً بلا منافس. */
export function suggestCardSupplier(charges: Array<{ date: string; postDate: string; amount: number }>, invoices: CardInvoice[]): string {
  const hits = new Map<string, { name: string; n: number }>();
  for (const c of charges) {
    const seen = new Set<string>();
    for (const inv of invoices) {
      const key = norm(inv.supplier);
      if (seen.has(key) || cardAmountGap(inv.amount, c.amount) === null || !inWindow(inv.date, c)) continue;
      seen.add(key);
      const h = hits.get(key) ?? { name: inv.supplier, n: 0 };
      h.n++;
      hits.set(key, h);
    }
  }
  const ranked = [...hits.values()].sort((a, b) => b.n - a.n);
  if (!ranked.length || (ranked[1] && ranked[1].n === ranked[0].n)) return "";
  return ranked[0].n >= Math.min(2, charges.length) ? ranked[0].name : "";
}

/** يقابل سداد البطاقة الوارد في كشفها بتحويلات السداد الخارجة من الحساب الأساسي. */
export function matchCardFunding(payments: Array<{ id: number; date: string; amount: number }>, transfers: Array<{ id: number; date: string; amount: number }>) {
  const pairs: Array<{ p: number; t: number; gap: number }> = [];
  payments.forEach((p, pi) =>
    transfers.forEach((t, ti) => {
      const gap = Math.abs(dayGap(p.date, t.date));
      if (Math.abs(p.amount - t.amount) < 0.01 && gap <= 2) pairs.push({ p: pi, t: ti, gap });
    }),
  );
  pairs.sort((a, b) => a.gap - b.gap || a.p - b.p || a.t - b.t);
  const byPayment = new Map<number, number>();
  const usedTransfers = new Set<number>();
  for (const x of pairs) {
    if (byPayment.has(x.p) || usedTransfers.has(x.t)) continue;
    byPayment.set(x.p, x.t);
    usedTransfers.add(x.t);
  }
  return { byPayment, usedTransfers };
}

async function loadInvoices(branchId: number, from: string, to: string): Promise<CardInvoice[]> {
  const db = getDb();
  const docDate = sql<string>`coalesce(${foodicsStockDocs.invoiceDate}, ${foodicsStockDocs.businessDate})`;
  const docs = await db
    .select({ party: foodicsStockDocs.party, supplierName: foodicsStockDocs.supplierName, state: foodicsStockDocs.state, total: foodicsStockDocs.total, date: docDate, reference: foodicsStockDocs.reference, invoiceNumber: foodicsStockDocs.invoiceNumber })
    .from(foodicsStockDocs)
    .where(and(eq(foodicsStockDocs.branchId, branchId), eq(foodicsStockDocs.kind, "purchase"), gte(docDate, from), lte(docDate, to)));
  const receipts = await db
    .select({ party: purchaseReceipts.supplier, total: purchaseReceipts.invoiceTotal, date: purchaseReceipts.businessDate, reference: purchaseReceipts.invoiceNumber })
    .from(purchaseReceipts)
    .where(and(eq(purchaseReceipts.branchId, branchId), ne(purchaseReceipts.paymentMethod, "cash"), gte(purchaseReceipts.businessDate, from), lte(purchaseReceipts.businessDate, to)));
  const out: CardInvoice[] = [];
  for (const d of docs) {
    if (d.state === "cancelled") continue;
    const supplier = (d.supplierName || d.party.split(" — أدخله ")[0]).trim();
    if (!supplier || !d.date) continue;
    out.push({ supplier, date: d.date, amount: round2(d.total), reference: [d.reference, d.invoiceNumber ? `فاتورة ${d.invoiceNumber}` : ""].filter(Boolean).join(" · "), source: "مشتريات فوديكس" });
  }
  for (const r of receipts) {
    const supplier = (r.party ?? "").trim();
    if (!supplier || !r.date) continue;
    out.push({ supplier, date: r.date, amount: round2(r.total), reference: r.reference ?? "", source: "استلام البضاعة" });
  }
  return out;
}

/**
 * مطابقة حساب البطاقة للفترة. null = لم يُرفع كشف بطاقة لهذه الفترة.
 *   - السداد الوارد ↔ تحويلات «سداد بطاقة ائتمانية» من الحساب الأساسي (المبلغ نفسه ± يومان).
 *   - المشتريات ↔ فواتير المورد المثبّت للتاجر.
 *   - ما بقي بلا فاتورة ولا توجيه يبقى على عهدة المسؤول عن البطاقة.
 */
export async function reconcileCard(branchId: number, from: string, to: string, rules: Awaited<ReturnType<typeof loadRules>>) {
  const db = getDb();
  const around = await db
    .select()
    .from(bankTransactions)
    .where(and(eq(bankTransactions.branchId, branchId), gte(bankTransactions.txDate, addDays(from, -3)), lte(bankTransactions.txDate, addDays(to, 3))))
    .orderBy(asc(bankTransactions.txDate), asc(bankTransactions.id));
  const cardAll = around.filter((t) => t.account === "card");
  const cardTxs = cardAll.filter((t) => t.txDate >= from && t.txDate <= to);
  if (!cardTxs.length) return null;

  const ruleOf = (t: (typeof around)[number]): Rule => {
    const r = txRule(t, rules);
    if (r) return { category: r.category, mappedName: r.mappedName, lagDays: r.lagDays, confirmed: true, overridden: r.overridden };
    const s = t.account === "card" ? suggestCardRule(t.counterparty) : suggestRule(t.counterparty, t.description, t.credit > 0);
    return { ...s, confirmed: false, overridden: false };
  };
  const baseRuleOf = (t: (typeof around)[number]): Rule => {
    const r = rules.get(t.counterparty);
    if (r) return { category: r.category, mappedName: r.mappedName, lagDays: r.lagDays, confirmed: true, overridden: false };
    return { ...suggestCardRule(t.counterparty), confirmed: false, overridden: false };
  };

  // ── السداد: كشف البطاقة ↔ الحساب الأساسي ──
  const isPayment = (t: (typeof around)[number]) => t.credit > 0 && t.counterparty === CARD_PAYMENT;
  const payments = cardAll.filter(isPayment).map((t) => ({ id: t.id, date: t.txDate, amount: t.credit }));
  const transfers = around.filter((t) => t.account === "main" && t.debit > 0 && ruleOf(t).category === "credit_card").map((t) => ({ id: t.id, date: t.txDate, amount: t.debit }));
  const fm = matchCardFunding(payments, transfers);
  const inside = (d: string) => d >= from && d <= to;
  const funding = payments
    .map((p, i) => ({ ...p, transfer: fm.byPayment.has(i) ? transfers[fm.byPayment.get(i)!] : null }))
    .filter((p) => inside(p.date))
    .map((p) => ({ date: p.date, amount: p.amount, transferDate: p.transfer?.date ?? null }));
  const transfersOnly = transfers.filter((t, i) => !fm.usedTransfers.has(i) && inside(t.date)).map((t) => ({ date: t.date, amount: t.amount }));

  // ── المشتريات ↔ الفواتير ──
  const invoices = await loadInvoices(branchId, addDays(from, -6), addDays(to, 3));
  const purchases = cardTxs.filter((t) => t.debit > 0).map((t) => ({ t, rule: ruleOf(t) }));
  const toMatch: CardCharge[] = purchases
    .filter((x) => x.rule.category === "supplier" && x.rule.mappedName)
    .map((x) => ({ id: x.t.id, date: x.t.txDate, postDate: x.t.reference, supplierKey: norm(x.rule.mappedName), amount: x.t.debit }));
  const matched = matchCardCharges(toMatch, invoices);

  const charges = purchases.map(({ t, rule }) => {
    const inv = matched.result.get(t.id) ?? null;
    let status: "matched" | "no_invoice" | "no_invoice_ok" | "directed" | "pending";
    if (rule.category === "supplier") status = inv ? "matched" : rule.mappedName ? "no_invoice" : rule.confirmed ? "no_invoice_ok" : "pending";
    else status = rule.confirmed ? "directed" : "pending";
    return {
      id: t.id,
      date: t.txDate,
      postDate: t.reference,
      merchant: t.counterparty,
      amount: t.debit,
      category: rule.category,
      categoryLabel: BANK_CATEGORIES[rule.category] ?? rule.category,
      mappedName: rule.mappedName,
      confirmed: rule.confirmed,
      overridden: rule.overridden,
      status,
      invoices: inv?.map((i) => ({ date: i.date, reference: i.reference, amount: i.amount })) ?? [],
    };
  });

  // التجّار: صف لكل تاجر ببنده ومورده (مثبّت أو مقترح بتطابق المبالغ)
  const merchants = new Map<string, { counterparty: string; count: number; total: number; rule: Rule; suggestedName: string; charges: Array<{ date: string; postDate: string; amount: number }> }>();
  for (const { t } of purchases) {
    const m = merchants.get(t.counterparty) ?? { counterparty: t.counterparty, count: 0, total: 0, rule: baseRuleOf(t), suggestedName: "", charges: [] };
    m.count++;
    m.total = round2(m.total + t.debit);
    m.charges.push({ date: t.txDate, postDate: t.reference, amount: t.debit });
    merchants.set(t.counterparty, m);
  }
  for (const m of merchants.values()) {
    if (m.rule.category === "supplier" && !m.rule.mappedName && !m.rule.confirmed) m.suggestedName = suggestCardSupplier(m.charges, invoices);
  }

  // فواتير موردي البطاقة داخل الفترة التي لم تقابلها عملية بطاقة
  const cardSuppliers = new Set(toMatch.map((c) => c.supplierKey));
  const invoicesWithoutCharge = invoices
    .filter((inv, i) => !matched.used.has(i) && cardSuppliers.has(norm(inv.supplier)) && inside(inv.date))
    .map((i) => ({ supplier: i.supplier, date: i.date, reference: i.reference, amount: i.amount, source: i.source }))
    .sort((a, b) => b.date.localeCompare(a.date));

  const sum = (list: Array<{ amount: number }>) => round2(list.reduce((a, x) => a + x.amount, 0));
  const refunds = round2(cardTxs.filter((t) => t.credit > 0 && !isPayment(t)).reduce((a, t) => a + t.credit, 0));
  const funded = sum(funding);
  const spent = sum(charges);
  const by = (...st: string[]) => sum(charges.filter((c) => st.includes(c.status)));
  return {
    custodian: await cardCustodian(branchId),
    totals: {
      transactions: cardTxs.length,
      funded,
      refunds,
      spent,
      matched: by("matched"),
      directed: by("directed", "no_invoice_ok"),
      open: by("no_invoice", "pending"),
      openCount: charges.filter((c) => c.status === "no_invoice" || c.status === "pending").length,
      /** موجب = صُرف بالبطاقة أكثر مما سُدّد لها في الفترة (يزيد الرصيد المستحق عليها) */
      net: round2(spent - funded - refunds),
      unconfirmed: [...merchants.values()].filter((m) => !m.rule.confirmed).length,
    },
    funding: funding.sort((a, b) => b.date.localeCompare(a.date)),
    transfersOnly,
    merchants: [...merchants.values()]
      .map(({ charges: _c, ...m }) => m)
      .sort((a, b) => Number(a.rule.confirmed) - Number(b.rule.confirmed) || b.total - a.total),
    charges: charges.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id),
    invoicesWithoutCharge,
  };
}
