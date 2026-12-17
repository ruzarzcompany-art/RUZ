/**
 * فحص ذاتي لحسابات النقدية وإقفال الشهر — بلا قاعدة بيانات وبلا شبكة.
 *
 * يشغّل السيناريوهات الخمسة المطلوبة على نفس دوال الخادم التي تعمل في
 * الإنتاج (server/finance.ts وقاموس الصلاحيات في server/permissions.ts)،
 * فأي تغيير يكسر معادلة أو يفتح صلاحية يسقط هنا قبل النشر.
 *
 * التشغيل:  npm run test:finance
 */

import assert from "node:assert/strict";
import {
  aggregateMonthlySales,
  cashRefundOf,
  carryOverAmount,
  commissionOf,
  commissionRateOf,
  decisionOutcome,
  deductionVariance,
  expectedDeduction,
  invoiceTotal,
  monthBounds,
  monthlyNet,
  monthlySettlementFigures,
  normalizeRate,
  parseMonthKey,
  paymentsTotal,
  remainingCash,
  settlementBase,
  settlementFigures,
  unsettledSales,
} from "../server/finance.js";
import { CARD_PAYMENT, cardAmountGap, matchCardCharges, matchCardFunding, norm, parseCardDescription, suggestCardRule, suggestCardSupplier } from "../server/bank.js";
import { buildStatement } from "../server/incomeStatement.js";
import { addDays, buildAdvice, buildPrepPlan, DEFAULT_GROUPS, forecastSeries, hourLabel, prepPlanMessages, rawForecast, renameFromProducts, roundUpForUnit, weekdayOf } from "../server/salesInsights.js";
import { buildPrepReport, prepDue, prepReportMessage, summarizePrepReports } from "../server/prepReport.js";
import {
  MODULE_DELETE_GRADE,
  MODULE_INDEX,
  PERMISSIONS,
  codesForModuleLevel,
  isDeleteAvailable,
} from "../server/permissions.js";

let failures = 0;
const lines: string[] = [];

function check(title: string, run: () => string): void {
  try {
    const detail = run();
    lines.push("  [ناجح] " + title + (detail ? " — " + detail : ""));
  } catch (error) {
    failures += 1;
    lines.push("  [فاشل] " + title + " — " + (error as Error).message);
  }
}

function section(title: string): void {
  lines.push("");
  lines.push(title);
}

/* ── 1) تقفيلة بمصاريف مفصّلة ─────────────────────────────────── */

section("١) تقفيلة بمصاريف مفصّلة (فاتورة واحدة تُخصم مرة واحدة)");

const invoices = [
  { description: "غاز", quantity: 1, unitPrice: 90, amount: 0 },
  { description: "دجاج", quantity: 12, unitPrice: 23.5, amount: 0 },
  { description: "لبن", quantity: 6, unitPrice: 7.25, amount: 0 },
  { description: "خضار (فاتورة بمبلغ صريح)", quantity: 3, unitPrice: 10, amount: 27.5 },
];

const invoiceAmounts = invoices.map((invoice) => invoiceTotal(invoice));
const expensesTotal = invoiceAmounts.reduce((total, value) => total + value, 0);
const cashSalesDay = 4200;

check("إجمالي كل فاتورة = الكمية × سعر الوحدة", () => {
  assert.deepEqual(invoiceAmounts, [90, 282, 43.5, 27.5]);
  return "90 + 282 + 43.5 + 27.5";
});

check("المبلغ الصريح يتقدّم على حاصل الضرب (فاتورة فيها ضريبة أو خصم)", () => {
  assert.equal(invoiceTotal({ quantity: 3, unitPrice: 10, amount: 27.5 }), 27.5);
  return "27.5 لا 30";
});

check("المتبقي النقدي = المبيعات النقدية − مصاريف اليوم", () => {
  assert.equal(expensesTotal, 443);
  assert.equal(remainingCash(cashSalesDay, expensesTotal), 3757);
  return "4200 − 443 = 3757";
});

check("قراءة المتبقي مرتين لا تخصم مرتين (الحساب قراءةً لا تخزيناً)", () => {
  const first = remainingCash(cashSalesDay, expensesTotal);
  const second = remainingCash(cashSalesDay, expensesTotal);
  assert.equal(first, second);
  return "3757 في القراءتين";
});

/* ── 2) تسوية شبكة بعمولة وضريبة ──────────────────────────────── */

section("٢) تسوية شبكة (فوديكس) بعمولة وضريبة");

const settlement = settlementFigures({
  salesAmount: 10000,
  receivedAmount: 9750,
  vatRate: 15,
  vatIncluded: true,
});

check("العمولة = المبيعات − المستلم", () => {
  assert.equal(settlement.commissionAmount, 250);
  return "10000 − 9750 = 250";
});

check("النسبة المئوية من المبيعات", () => {
  assert.equal(settlement.commissionRate, 2.5);
  return "2.5%";
});

check("الضريبة مستخرجة من داخل العمولة (شاملة)", () => {
  assert.equal(settlement.vatAmount, 32.61);
  assert.equal(settlement.commissionBeforeVat, 217.39);
  return "250 = 217.39 + 32.61";
});

check("الضريبة تُضاف فوق العمولة عند vatIncluded = false", () => {
  const added = settlementFigures({
    salesAmount: 10000,
    receivedAmount: 9750,
    vatRate: 15,
    vatIncluded: false,
  });
  assert.equal(added.vatAmount, 37.5);
  assert.equal(added.commissionBeforeVat, 250);
  return "250 + 37.5";
});

check("الضريبة اختيارية: بلا نسبة لا ضريبة", () => {
  const noVat = settlementFigures({ salesAmount: 8000, receivedAmount: 7800 });
  assert.equal(noVat.vatAmount, 0);
  assert.equal(noVat.commissionAmount, 200);
  assert.equal(noVat.commissionRate, 2.5);
  return "عمولة 200 بنسبة 2.5% بلا ضريبة";
});

/* ── 3) إقفال شهر باعتماد الترحيل ─────────────────────────────── */

section("٣) إقفال شهر باعتماد الترحيل");

const july = {
  openingBalance: 0,
  cashSalesTotal: 60000,
  expensesTotal: 12500,
};
const julyNet = monthlyNet(july);
const carry = decisionOutcome(julyNet, "carry_forward");

check("الصافي = المرحّل + النقدي المتراكم − المصاريف", () => {
  assert.equal(julyNet, 47500);
  return "0 + 60000 − 12500 = 47500";
});

check("القرار: الشهر يُقفل بحالة (مُرحّل للشهر الجديد)", () => {
  assert.equal(carry.status, "carried_forward");
  assert.equal(carry.carriedAmount, 47500);
  return "المرحّل 47500";
});

check("بداية الشهر الجديد = صافي الشهر المُقفل", () => {
  const august = monthlyNet({
    openingBalance: carry.nextOpening,
    cashSalesTotal: 30000,
    expensesTotal: 5000,
  });
  assert.equal(carry.nextOpening, 47500);
  assert.equal(august, 72500);
  return "47500 + 30000 − 5000 = 72500";
});

check("الرجيع النقدي يُطرح من صافي الشهر (نوفمبر 2026)", () => {
  const november = monthlyNet({
    openingBalance: 0,
    cashSalesTotal: 19915.5,
    cashRefundsTotal: 991,
    expensesTotal: 10891.69,
  });
  assert.equal(november, 8032.81);
  return "19915.5 − 991 − 10891.69 = 8032.81";
});

check("رجيع التقفيلة = العهدة + النقد − مصاريف الدرج − المتوقّع", () => {
  assert.equal(
    cashRefundOf({ openingFloat: 500, cashSales: 800, expenses: 100, expectedCash: 1150 }),
    50,
  );
  assert.equal(
    cashRefundOf({ openingFloat: 500, cashSales: 800, expenses: 100, expectedCash: 1200 }),
    0,
  );
  return "500 + 800 − 100 − 1150 = 50";
});

/* ── 4) إقفال شهر بتصفير ──────────────────────────────────────── */

section("٤) إقفال شهر بتصفير");

const reset = decisionOutcome(julyNet, "reset");

check("القرار: الشهر يُقفل بحالة (مُصفَّر) ولا يُرحّل شيء", () => {
  assert.equal(reset.status, "reset");
  assert.equal(reset.carriedAmount, 0);
  return "الصافي 47500 لم يُرحّل";
});

check("الشهر الجديد يبدأ من صفر", () => {
  const august = monthlyNet({
    openingBalance: reset.nextOpening,
    cashSalesTotal: 30000,
    expensesTotal: 5000,
  });
  assert.equal(reset.nextOpening, 0);
  assert.equal(august, 25000);
  return "0 + 30000 − 5000 = 25000";
});

check("حدود الشهر تُقرأ من مفتاحه بصيغة YYYY-MM", () => {
  const period = parseMonthKey("2026-07");
  assert.ok(period);
  const bounds = monthBounds(period.year, period.month);
  assert.deepEqual(bounds, { from: "2026-07-01", to: "2026-07-31" });
  assert.equal(parseMonthKey("2026-13"), null);
  return "2026-07-01 ← 2026-07-31";
});

/* ── 5) موظف بدون صلاحية ──────────────────────────────────────── */

section("٥) موظف بدون صلاحية الترحيل أو التصفير");

/** رموز موظف مُنح «عرض ملخص الإقفال» وحده (درجة 1 في بنده). */
const viewerCodes = new Set(codesForModuleLevel("monthly_summary", 1));
/** رموز موظف بلا أي بند من بنود الإقفال (كل بنوده درجة 0). */
const noneCodes = new Set([
  ...codesForModuleLevel("monthly_summary", 0),
  ...codesForModuleLevel("monthly_carry_forward", 0),
  ...codesForModuleLevel("monthly_reset", 0),
]);

check("البنود الثلاثة موجودة في قاموس الصلاحيات بخانة صح واحدة لكل بند", () => {
  for (const key of ["monthly_summary", "monthly_carry_forward", "monthly_reset"]) {
    const module = MODULE_INDEX.get(key);
    assert.ok(module, "البند مفقود: " + key);
    assert.equal(module.levels.length, 1, "البند " + key + " ليس خانة واحدة");
    assert.equal(isDeleteAvailable(key), false);
  }
  return "عرض الملخص / اعتماد الترحيل / تصفير الرصيد";
});

check("من مُنح العرض وحده لا يملك رمز الترحيل ولا رمز التصفير", () => {
  assert.ok(viewerCodes.has(PERMISSIONS.monthlySummaryView));
  assert.equal(viewerCodes.has(PERMISSIONS.monthlyCarryForward), false);
  assert.equal(viewerCodes.has(PERMISSIONS.monthlyReset), false);
  return "يرى الملخّص ولا يرى الأزرار";
});

check("من لا بند له لا يملك أي رمز من رموز الإقفال", () => {
  assert.equal(noneCodes.size, 0);
  return "لا عرض ولا ترحيل ولا تصفير";
});

check("منح الترحيل لا يمنح التصفير (بندان مستقلان)", () => {
  const carryCodes = new Set(codesForModuleLevel("monthly_carry_forward", 1));
  const resetCodes = new Set(codesForModuleLevel("monthly_reset", 1));
  assert.ok(carryCodes.has(PERMISSIONS.monthlyCarryForward));
  assert.equal(carryCodes.has(PERMISSIONS.monthlyReset), false);
  assert.ok(resetCodes.has(PERMISSIONS.monthlyReset));
  assert.equal(resetCodes.has(PERMISSIONS.monthlyCarryForward), false);
  return "كل زر ببنده";
});

check("بندا المصاريف والتسويات فيهما خانة حذف مستقلة", () => {
  assert.ok(MODULE_DELETE_GRADE.cash_expenses);
  assert.ok(MODULE_DELETE_GRADE.settlements);
  assert.equal(isDeleteAvailable("cash_expenses"), true);
  assert.equal(isDeleteAvailable("settlements"), true);
  return "الحذف يُمنح أو يُسحب وحده";
});

check("درجات بند التسويات: التأكيد في الدرجة الرابعة وحدها", () => {
  const level3 = new Set(codesForModuleLevel("settlements", 3));
  const level4 = new Set(codesForModuleLevel("settlements", 4));
  assert.equal(level3.has(PERMISSIONS.settlementsConfirm), false);
  assert.ok(level4.has(PERMISSIONS.settlementsConfirm));
  return "من يعدّل لا يؤكّد السداد";
});

/* ── 6) مصاريف مكتوبة داخل صفحة التقفيل ───────────────────────── */

section("٦) المصاريف داخل صفحة تقفيل الكاشير (سطر بحقلين: بيان ومبلغ)");

/** أسطر المصروف كما تُكتب في الصفحة: البيان والمبلغ لا غير. */
const closingExpenseLines = [
  { label: "غاز", amount: 90 },
  { label: "دجاج", amount: 282 },
  { label: "لبن", amount: 43.5 },
  { label: "خضار", amount: 27.5 },
];

const closingExpenses = aggregateMonthlySales(closingExpenseLines);

check("مصروفات التقفيلة = مجموع أسطرها المكتوبة في الصفحة نفسها", () => {
  assert.equal(closingExpenses, 443);
  return "90 + 282 + 43.5 + 27.5 = 443";
});

check("كل مصروف يُخصم تلقائياً من نقدي التقفيلة", () => {
  assert.equal(remainingCash(4200, closingExpenses), 3757);
  return "4200 − 443 = 3757";
});

check("سطر بلا مبلغ لا يغيّر شيئاً، وحذف سطر يعيد المبلغ فوراً", () => {
  const withEmpty = aggregateMonthlySales([
    ...closingExpenseLines,
    { label: "بلا مبلغ", amount: 0 },
  ]);
  assert.equal(withEmpty, 443);
  const afterDelete = aggregateMonthlySales(
    closingExpenseLines.filter((line) => line.label !== "دجاج"),
  );
  assert.equal(afterDelete, 161);
  assert.equal(remainingCash(4200, afterDelete), 4039);
  return "بعد حذف الدجاج: 161 والمتبقي 4039";
});

/* ── 7) تسوية شبكة على المجمَّع الشهري ────────────────────────── */

section("٧) تسوية شبكة (مدى) على المجمَّع الشهري لا على يوم واحد");

/** مبيعات مدى كما تجمّعت من تقفيلات الشهر يوماً بيوم. */
const madaDays = [
  { amount: 4000 },
  { amount: 3500 },
  { amount: 1600 },
  { amount: 900 },
];
const madaMonth = aggregateMonthlySales(madaDays);
const madaSettlement = settlementFigures({
  salesAmount: madaMonth,
  receivedAmount: 9750,
  vatRate: 15,
  vatIncluded: true,
});

check("المبالغ تتجمّع طوال الشهر من التقفيلات اليومية", () => {
  assert.equal(madaMonth, 10000);
  return "4000 + 3500 + 1600 + 900 = 10000";
});

check("العمولة = المبيعات المجمّعة − المستلم في البنك", () => {
  assert.equal(commissionOf(madaMonth, 9750), 250);
  assert.equal(madaSettlement.commissionAmount, 250);
  return "10000 − 9750 = 250";
});

check("النسبة = العمولة ÷ المبيعات × 100 على المجمَّع الشهري", () => {
  assert.equal(commissionRateOf(250, madaMonth), 2.5);
  assert.equal(madaSettlement.commissionRate, 2.5);
  return "250 ÷ 10000 × 100 = 2.5%";
});

check("التسوية اليومية تُخرج نسبة مضلِّلة، والشهرية هي الصحيحة", () => {
  // حوالة واحدة وصلت في يوم واحد لو نُسبت إلى مبيعات ذلك اليوم وحده
  const daily = settlementFigures({ salesAmount: 4000, receivedAmount: 3750 });
  assert.equal(daily.commissionRate, 6.25);
  assert.notEqual(daily.commissionRate, madaSettlement.commissionRate);
  return "6.25% ليوم واحد مقابل 2.5% للشهر المجمَّع";
});

check("ما لم يدخل تسويةً بعد = المجمَّع − ما سُوّي", () => {
  assert.equal(unsettledSales(madaMonth, 10000), 0);
  assert.equal(unsettledSales(madaMonth, 6000), 4000);
  return "بقي 4000 بلا تسوية";
});

/* ── 8) تسوية تطبيق توصيل في قسم مستقل ────────────────────────── */

section("٨) تسوية تطبيق توصيل (جاهز) — قسم مستقل بتجميعه الخاص");

const jahezDays = [{ amount: 2000 }, { amount: 1800 }, { amount: 1200 }];
const jahezMonth = aggregateMonthlySales(jahezDays);
const jahezSettlement = settlementFigures({
  salesAmount: jahezMonth,
  receivedAmount: 4250,
  vatRate: 15,
  vatIncluded: true,
});

check("تجميع التطبيق مستقل عن تجميع الشبكات", () => {
  assert.equal(jahezMonth, 5000);
  assert.notEqual(jahezMonth, madaMonth);
  return "الشبكة 10000 والتطبيق 5000 لا يختلطان";
});

check("عمولة التطبيق ونسبتها من مجمَّعه هو", () => {
  assert.equal(jahezSettlement.commissionAmount, 750);
  assert.equal(jahezSettlement.commissionRate, 15);
  return "5000 − 4250 = 750 بنسبة 15%";
});

check("ضريبة العمولة تُستخرج من داخلها في التطبيق كما في الشبكة", () => {
  assert.equal(jahezSettlement.vatAmount, 97.83);
  assert.equal(jahezSettlement.commissionBeforeVat, 652.17);
  return "750 = 652.17 + 97.83";
});

check("خلط النوعين في تسوية واحدة يُخرج نسبة ثالثة مخالفة للاثنتين", () => {
  const mixed = settlementFigures({
    salesAmount: madaMonth + jahezMonth,
    receivedAmount: 9750 + 4250,
  });
  assert.equal(mixed.commissionRate, 6.67);
  assert.notEqual(mixed.commissionRate, madaSettlement.commissionRate);
  assert.notEqual(mixed.commissionRate, jahezSettlement.commissionRate);
  return "6.67% مخلوطة مقابل 2.5% و15% مفصولتين";
});

/* ── 9) بندا المتبقي والرصيد الشهري ───────────────────────────── */

section("٩) «المتبقي النقدي» و«الرصيد الشهري» بندان مستقلان");

check("لكل بند خانة صح واحدة بلا سلّم درجات ولا حذف", () => {
  for (const key of ["cash_remaining", "cash_monthly_balance"]) {
    const module = MODULE_INDEX.get(key);
    assert.ok(module, "البند مفقود: " + key);
    assert.equal(module.levels.length, 1);
    assert.equal(isDeleteAvailable(key), false);
  }
  return "المتبقي النقدي / الرصيد النقدي الشهري";
});

check("منح أحدهما لا يمنح الآخر ولا يمنح شيئاً من بنود الإقفال", () => {
  const remainingCodes = new Set(codesForModuleLevel("cash_remaining", 1));
  const balanceCodes = new Set(codesForModuleLevel("cash_monthly_balance", 1));

  assert.ok(remainingCodes.has(PERMISSIONS.cashRemainingView));
  assert.equal(remainingCodes.has(PERMISSIONS.cashMonthlyBalanceView), false);
  assert.equal(remainingCodes.has(PERMISSIONS.monthlySummaryView), false);

  assert.ok(balanceCodes.has(PERMISSIONS.cashMonthlyBalanceView));
  assert.equal(balanceCodes.has(PERMISSIONS.cashRemainingView), false);
  assert.equal(balanceCodes.has(PERMISSIONS.monthlyCarryForward), false);
  return "كل خانة ببندها";
});

check("من لا بند له لا يرى المتبقي ولا الرصيد الشهري", () => {
  const none = new Set([
    ...codesForModuleLevel("cash_remaining", 0),
    ...codesForModuleLevel("cash_monthly_balance", 0),
  ]);
  assert.equal(none.size, 0);
  return "صفر رمز";
});

/* ── 10) نسبة العقد والمتوقع والمخصوم الفعلي والفرق ───────────── */

section("١٠) نسبة العقد والمبلغ المتوقع والمخصوم الفعلي والفرق");

/** مدى: مبيعات الشهر 10000، عقدها 2%، وصل 9750 وكشفها يقول خُصم 250. */
const madaContract = monthlySettlementFigures({
  monthlySales: 10000,
  receivedAmount: 9750,
  actualDeducted: 250,
  contractRate: 2,
  vatRate: 15,
  vatIncluded: true,
});

check("الأساس المستحق = مبيعات الشهر + المرحّل من السابق", () => {
  assert.equal(settlementBase(10000, 0), 10000);
  assert.equal(settlementBase(8000, 3800), 11800);
  assert.equal(madaContract.settlementBase, 10000);
  return "8000 + 3800 = 11800";
});

check("المتوقع خصمه = الأساس × نسبة العقد ÷ 100", () => {
  assert.equal(expectedDeduction(10000, 2), 200);
  assert.equal(expectedDeduction(11800, 2), 236);
  assert.equal(madaContract.expectedAmount, 200);
  return "10000 × 2% = 200";
});

check("الفرق = المخصوم الفعلي − المتوقع (موجب = خُصم أكثر من العقد)", () => {
  assert.equal(deductionVariance(250, 200), 50);
  assert.equal(madaContract.actualDeducted, 250);
  assert.equal(madaContract.varianceAmount, 50);
  return "250 − 200 = 50 مطالبة على مدى";
});

check("العمولة = المخصوم الفعلي بالضبط، والنسبة عمولة ÷ الأساس × 100", () => {
  assert.equal(madaContract.commissionAmount, 250);
  assert.equal(madaContract.commissionRate, 2.5);
  return "250 ÷ 10000 = 2.5% مقابل عقد 2%";
});

check("ضريبة العمولة تُستخرج من المخصوم الفعلي لا من فرق الحوالة", () => {
  assert.equal(madaContract.vatAmount, 32.61);
  assert.equal(madaContract.commissionBeforeVat, 217.39);
  return "250 = 217.39 + 32.61";
});

check("نسبة العقد تُقصّ داخل 0..100 ولا تقبل عبثاً", () => {
  assert.equal(normalizeRate(2.5), 2.5);
  assert.equal(normalizeRate(120), 100);
  assert.equal(normalizeRate(-5), 0);
  assert.equal(normalizeRate(null), 0);
  assert.equal(normalizeRate("abc"), 0);
  return "120 ← 100 و−5 ← 0";
});

check("جاهز (تطبيق توصيل) بعقد 15%: الفعلي مطابق للمتوقع فلا فرق", () => {
  const jahez = monthlySettlementFigures({
    monthlySales: 5000,
    receivedAmount: 4250,
    actualDeducted: 750,
    contractRate: 15,
    vatRate: 15,
    vatIncluded: true,
  });
  assert.equal(jahez.expectedAmount, 750);
  assert.equal(jahez.varianceAmount, 0);
  assert.equal(jahez.commissionRate, 15);
  assert.equal(jahez.vatAmount, 97.83);
  return "5000 × 15% = 750 = المخصوم الفعلي";
});

/* ── 11) ترحيل ما لم يُحوَّل إلى الشهر الجديد ──────────────────── */

section("١١) ترحيل المبالغ التي لم تتم تحويلها إلى الشهر الجديد");

/** الشهر الأول: مبيعات 10000، عقد 2%، وصل 6000 فقط والمخصوم الفعلي 200. */
const monthOne = monthlySettlementFigures({
  monthlySales: 10000,
  receivedAmount: 6000,
  actualDeducted: 200,
  contractRate: 2,
});

check("المرحّل = الأساس − المحوّل − المخصوم الفعلي", () => {
  assert.equal(carryOverAmount(10000, 6000, 200), 3800);
  assert.equal(monthOne.carriedOutAmount, 3800);
  return "10000 − 6000 − 200 = 3800";
});

check("نقص الحوالة يُفسَّر جزءين: خصمٌ معروف ومبلغ لم يُحوَّل بعد", () => {
  assert.equal(monthOne.actualDeducted, 200);
  assert.equal(monthOne.commissionAmount, 200);
  assert.equal(
    monthOne.settlementBase - monthOne.receivedAmount,
    monthOne.actualDeducted + monthOne.carriedOutAmount,
  );
  return "4000 = 200 خصماً + 3800 مرحّلاً";
});

check("الشهر الجديد: المرحّل يدخل أساسه ولا يُضاف إلى مبيعاته", () => {
  const monthTwo = monthlySettlementFigures({
    monthlySales: 8000,
    carriedInAmount: monthOne.carriedOutAmount,
    receivedAmount: 11564,
    actualDeducted: 236,
    contractRate: 2,
  });
  assert.equal(monthTwo.monthlySales, 8000);
  assert.equal(monthTwo.carriedInAmount, 3800);
  assert.equal(monthTwo.settlementBase, 11800);
  assert.equal(monthTwo.expectedAmount, 236);
  assert.equal(monthTwo.varianceAmount, 0);
  assert.equal(monthTwo.carriedOutAmount, 0);
  return "8000 + 3800 = 11800 سُدّد كاملاً فأُغلق الترحيل";
});

check("جهة لم يصل منها شيء: كل الأساس يُرحَّل ولا عمولة تُحتسب", () => {
  const nothing = monthlySettlementFigures({
    monthlySales: 5000,
    receivedAmount: 0,
    actualDeducted: 0,
  });
  assert.equal(nothing.carriedOutAmount, 5000);
  assert.equal(nothing.commissionAmount, 0);
  assert.equal(nothing.commissionRate, 0);
  return "5000 كلها تنتظر التحويل";
});

check("وصول أكثر من المستحق لا يُنشئ ترحيلاً بالسالب", () => {
  assert.equal(carryOverAmount(1000, 1200, 0), 0);
  const over = monthlySettlementFigures({
    monthlySales: 1000,
    receivedAmount: 1200,
    actualDeducted: 0,
  });
  assert.equal(over.carriedOutAmount, 0);
  return "الترحيل لا يقلّ عن صفر";
});

check("الترحيل مرة واحدة: المرحّل الداخل لا يتضاعف مهما أُعيد الحساب", () => {
  const input = {
    monthlySales: 8000,
    carriedInAmount: 3800,
    receivedAmount: 5000,
    actualDeducted: 100,
    contractRate: 2,
  };
  const first = monthlySettlementFigures(input);
  const second = monthlySettlementFigures(input);
  assert.equal(first.settlementBase, 11800);
  assert.deepEqual(first, second);
  return "11800 في الحسابين لا 15600";
});

/* ── 12) دفعات التحويل والتوافق مع السلوك السابق ──────────────── */

section("١٢) إضافة مبالغ التحويل على دفعات، والتوافق مع البيانات السابقة");

check("المستلم = مجموع الدفعات لا رقماً مكتوباً فوقها", () => {
  assert.equal(paymentsTotal([{ amount: 3000 }, { amount: 1250 }]), 4250);
  assert.equal(paymentsTotal([]), 0);
  assert.equal(paymentsTotal([{ amount: 1000 }, { amount: null }]), 1000);
  return "3000 + 1250 = 4250";
});

check("إضافة دفعة تُنقص المرحّل بمقدارها بالضبط", () => {
  const before = monthlySettlementFigures({
    monthlySales: 10000,
    receivedAmount: paymentsTotal([{ amount: 6000 }]),
    actualDeducted: 200,
  });
  const after = monthlySettlementFigures({
    monthlySales: 10000,
    receivedAmount: paymentsTotal([{ amount: 6000 }, { amount: 1800 }]),
    actualDeducted: 200,
  });
  assert.equal(before.carriedOutAmount, 3800);
  assert.equal(after.receivedAmount, 7800);
  assert.equal(after.carriedOutAmount, 2000);
  return "3800 − 1800 = 2000";
});

check("بلا مخصوم فعلي: النتيجة مطابقة للسلوك السابق حرفياً ولا ترحيل", () => {
  const legacy = settlementFigures({ salesAmount: 10000, receivedAmount: 9750 });
  const upgraded = monthlySettlementFigures({
    monthlySales: 10000,
    receivedAmount: 9750,
  });
  assert.equal(upgraded.commissionAmount, legacy.commissionAmount);
  assert.equal(upgraded.commissionRate, legacy.commissionRate);
  assert.equal(upgraded.vatAmount, legacy.vatAmount);
  assert.equal(upgraded.expectedAmount, 0);
  assert.equal(upgraded.varianceAmount, 0);
  assert.equal(upgraded.carriedOutAmount, 0);
  return "عمولة 250 بنسبة 2.5% كما كانت، ولا مبلغ مرحّل";
});

check("بلا نسبة عقد لا مبلغ متوقع ولا فرق (الحقل اختياري)", () => {
  const noContract = monthlySettlementFigures({
    monthlySales: 10000,
    receivedAmount: 9800,
    actualDeducted: 150,
  });
  assert.equal(noContract.contractRate, 0);
  assert.equal(noContract.expectedAmount, 0);
  assert.equal(noContract.varianceAmount, 0);
  assert.equal(noContract.carriedOutAmount, 50);
  return "خصم 150 ومرحّل 50 بلا عقد";
});

check("مجاميع تقرير نهاية الشهر: الشبكات والتطبيقات يُجمعان بلا اختلاط", () => {
  const networkRow = monthlySettlementFigures({
    monthlySales: 10000,
    receivedAmount: 6000,
    actualDeducted: 200,
    contractRate: 2,
  });
  const appRow = monthlySettlementFigures({
    monthlySales: 5000,
    receivedAmount: 4250,
    actualDeducted: 750,
    contractRate: 15,
  });
  const baseTotal = networkRow.settlementBase + appRow.settlementBase;
  const expectedTotal = networkRow.expectedAmount + appRow.expectedAmount;
  const actualTotal = networkRow.actualDeducted + appRow.actualDeducted;
  const carryTotal = networkRow.carriedOutAmount + appRow.carriedOutAmount;
  assert.equal(baseTotal, 15000);
  assert.equal(expectedTotal, 950);
  assert.equal(actualTotal, 950);
  assert.equal(carryTotal, 3800);
  assert.equal(networkRow.commissionRate, 2);
  assert.equal(appRow.commissionRate, 15);
  return "أساس 15000، متوقع 950، فعلي 950، مرحّل 3800";
});

/* ── حساب البطاقة الائتمانية (عهدة) ───────────────────────────── */

check("البطاقة: كل عملية تُطابق فاتورة موردها بالمبلغ وأقرب تاريخ", () => {
  const supplierKey = norm("مؤسسة فروج الجزيرة للدواجن");
  const invoices = [
    { supplier: "مؤسسة فروج الجزيرة للدواجن", date: "2026-12-08", amount: 657.99, reference: "A", source: "مشتريات فوديكس" },
    { supplier: "مؤسسة فروج الجزيرة للدواجن", date: "2026-12-01", amount: 253, reference: "B", source: "مشتريات فوديكس" },
    { supplier: "مؤسسة فروج الجزيرة للدواجن", date: "2026-12-02", amount: 253, reference: "C", source: "مشتريات فوديكس" },
    { supplier: "شركة المراعي", date: "2026-12-08", amount: 657.99, reference: "D", source: "مشتريات فوديكس" },
    { supplier: "مؤسسة فروج الجزيرة للدواجن", date: "2026-12-05", amount: 1000, reference: "E", source: "مشتريات فوديكس" },
    { supplier: "مؤسسة فروج الجزيرة للدواجن", date: "2026-12-05", amount: 194.97, reference: "F", source: "مشتريات فوديكس" },
  ];
  const charges = [
    { id: 1, date: "2026-12-08", postDate: "2026-12-10", supplierKey, amount: 657.99 },
    { id: 2, date: "2026-12-01", postDate: "2026-12-03", supplierKey, amount: 253 },
    { id: 3, date: "2026-12-05", postDate: "2026-12-08", supplierKey, amount: 1194.97 },
    { id: 4, date: "2026-11-10", postDate: "2026-11-12", supplierKey, amount: 253 },
  ];
  const { result, used } = matchCardCharges(charges, invoices);
  assert.equal(result.get(1)?.[0].reference, "A");
  // فاتورتان بالمبلغ نفسه: تؤخذ الأقرب تاريخاً ولا تُستعمل الفاتورة مرتين
  assert.equal(result.get(2)?.[0].reference, "B");
  // عملية واحدة سدّدت فاتورتين
  assert.deepEqual(result.get(3)?.map((i) => i.reference).sort(), ["E", "F"]);
  // خارج نافذة التاريخ: تبقى بلا فاتورة
  assert.equal(result.has(4), false);
  // فاتورة مورد آخر بالمبلغ نفسه لا تُمسّ
  assert.equal(used.has(3), false);
  assert.equal(used.has(2), false);
  return "3 مطابقة (إحداها بفاتورتين) وواحدة بلا فاتورة";
});

check("البطاقة: اقتراح المورد بتطابق المبالغ، وسدادها ↔ تحويل الحساب الأساسي", () => {
  const invoices = [
    { supplier: "شركة المراعي", date: "2026-12-08", amount: 198.77, reference: "", source: "" },
    { supplier: "شركة المراعي", date: "2026-11-30", amount: 464.74, reference: "", source: "" },
    { supplier: "نستو NESTO", date: "2026-12-05", amount: 2099.4, reference: "", source: "" },
  ];
  const almarai = [
    { date: "2026-12-08", postDate: "2026-12-10", amount: 198.77 },
    { date: "2026-11-30", postDate: "2026-12-02", amount: 464.74 },
  ];
  assert.equal(suggestCardSupplier(almarai, invoices), "شركة المراعي");
  assert.equal(suggestCardSupplier([{ date: "2026-12-05", postDate: "2026-12-07", amount: 50 }], invoices), "");
  assert.equal(suggestCardRule("UNIQUE FUEL RIY").category, "operating_expenses");
  assert.equal(parseCardDescription("PAYMENT RECEIVED - THANK YOU").counterparty, CARD_PAYMENT);

  const payments = [
    { id: 1, date: "2026-12-05", amount: 3000 },
    { id: 2, date: "2026-12-05", amount: 2000 },
    { id: 3, date: "2026-12-06", amount: 2000 },
    { id: 4, date: "2026-12-08", amount: 200 },
  ];
  const transfers = [
    { id: 11, date: "2026-12-05", amount: 2000 },
    { id: 12, date: "2026-12-04", amount: 3000 },
    { id: 13, date: "2026-12-06", amount: 2000 },
    { id: 14, date: "2026-12-07", amount: 5000 },
  ];
  const m = matchCardFunding(payments, transfers);
  assert.equal(m.byPayment.get(0), 1);
  assert.equal(m.byPayment.get(1), 0);
  assert.equal(m.byPayment.get(2), 2);
  assert.equal(m.byPayment.has(3), false);
  assert.equal(m.usedTransfers.has(3), false);
  return "اقتراح المراعي، 3 سدادات مطابقة، وسداد وتحويل بلا مقابل";
});

check("البطاقة: فاتورة فوديكس قبل الضريبة تُطابق المخصوم شاملاً 15٪", () => {
  const supplierKey = norm("مؤسسة فروج الجزيرة للدواجن");
  const inv = (date: string, amount: number, reference: string) => ({ supplier: "مؤسسة فروج الجزيرة للدواجن", date, amount, reference, source: "مشتريات فوديكس" });
  const invoices = [inv("2026-12-08", 571.8, "A"), inv("2026-12-07", 804.2, "B"), inv("2026-12-01", 219.6, "C"), inv("2026-12-01", 1545.91, "D"), inv("2026-12-05", 1827, "E"), inv("2026-12-06", 700, "F")];
  const charges = [
    { id: 1, date: "2026-12-08", postDate: "2026-12-10", supplierKey, amount: 657.99 },
    { id: 2, date: "2026-12-07", postDate: "2026-12-09", supplierKey, amount: 924.98 },
    { id: 3, date: "2026-12-01", postDate: "2026-12-03", supplierKey, amount: 253 },
    { id: 4, date: "2026-12-01", postDate: "2026-12-03", supplierKey, amount: 1777.72 },
    { id: 5, date: "2026-12-05", postDate: "2026-12-07", supplierKey, amount: 2099.4 },
    { id: 6, date: "2026-12-06", postDate: "2026-12-08", supplierKey, amount: 792.99 },
  ];
  const { result } = matchCardCharges(charges, invoices);
  assert.deepEqual([1, 2, 3, 4, 5].map((id) => result.get(id)?.[0].reference), ["A", "B", "C", "D", "E"]);
  // 700 × 1.15 = 805 ≠ 792.99: فرق حقيقي لا تقريب، فتبقى بلا فاتورة
  assert.equal(result.has(6), false);
  assert.equal(cardAmountGap(14.36, 16.5) !== null, true);
  assert.equal(cardAmountGap(14.36, 19.5), null);
  assert.equal(cardAmountGap(100, 100.04) !== null, true);
  assert.equal(cardAmountGap(100, 110), null);
  return "5 مطابقة بالضريبة وواحدة بفرق حقيقي";
});

/* ── التقرير الشهري (قائمة الدخل) ─────────────────────────────── */

check("تقرير الشهر: الربح = المبيعات بلا ضريبة − المشتريات − المصاريف − نصيب البنود الدورية", () => {
  const st = buildStatement({
    month: "2026-11",
    days: 30,
    sales: { gross: 115000, cash: 15000, card: 80000, delivery: 20000, discounts: 0, refunds: 0 },
    invoices: [
      { supplier: "مورد أ", net: 30000, vatExempt: false },
      { supplier: "مورد أ", net: 5000, vatExempt: false },
      { supplier: "مورد ب", net: 5000, vatExempt: true },
    ],
    expenses: [
      { group: "salaries", name: "رواتب شهر 10", amount: 20000, source: "bank", date: "2026-11-02" },
      { group: "government", name: "رخص عمل الموظفين", amount: 19400, source: "bank", date: "2026-11-05" },
      { group: "government", name: "العامة للتأمينات", amount: 3000, source: "bank", date: "2026-11-05" },
      { group: "cash_drawer", name: "فحم", amount: 1000, source: "cash", date: "2026-11-12" },
    ],
    commissions: 5000,
    otherIncome: [{ name: "دعم حكومي", amount: 14000 }],
    accruals: [
      { name: "إيجار المحل", monthly: 9166.67, keywords: ["إيجار المحل"] },
      { name: "رخص العمل", monthly: 6533.33, keywords: ["رخص عمل"] },
    ],
    unlinkedPayments: [{ name: "جهة بلا فاتورة", amount: 6162 }],
    ownerDraws: 0,
    cardOpen: { amount: 0, count: 0 },
    bankBalance: 15000,
    cashNet: 8000,
  });
  assert.equal(st.sales.net, 100000);
  assert.equal(st.purchases.net, 40000);
  assert.equal(st.totals.grossProfit, 60000);
  // رخص العمل المدفوعة (19400) خرجت من المصاريف وحلّ محلها نصيب الشهر
  assert.equal(st.totals.expenses, 29000);
  assert.equal(st.totals.accruals, 15700);
  assert.equal(st.totals.operating, 15300);
  assert.equal(st.totals.net, 29300);
  assert.equal(st.accruals.find((a) => a.name === "رخص العمل")?.paid, 19400);
  assert.equal(st.kpis.foodCost, 40);
  // مورد «بلا ضريبة» لا تُخصم له ضريبة مشتريات
  assert.equal(st.vat.input, 5250);
  assert.equal(st.vat.due, 9750);
  assert.equal(st.flags.unlinkedTotal, 6162);
  assert.equal(st.purchases.suppliers[0].share, 87.5);
  return "مبيعات 100000، ربح تشغيل 15300، ضريبة مستحقة 9750";
});

check("النصائح: مبيعات التعادل اليومية وساعات العمل وأيام الأسبوع", () => {
  const days = Array.from({ length: 28 }, (_, i) => {
    const date = addDays("2026-11-01", i);
    return { date, sales: weekdayOf(date) === 5 ? 8000 : weekdayOf(date) === 1 ? 3000 : 5000, orders: 100 };
  });
  const hours = [12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0].map((hour) => ({ hour, sales: hour === 12 ? 3000 : hour === 13 || hour === 21 ? 30000 : 10000, orders: 50, days: 28 }));
  const advice = buildAdvice({ salesNet: 100000, salesGross: 115000, purchasesNet: 48000, commissions: 7000, fixedMonthly: 54000, daysInMonth: 30, daysWithSales: 30, discounts: 5000, deliveryGross: 15000, hours, days });
  const byTitle = new Map(advice.map((x) => [x.title, x.text]));
  // التعادل: 54000 ÷ (1 − 0.55) = 120000 صافي ← ×1.15 ÷ 30 = 4600 يومياً، والمتوسط 3833
  assert.match(byTitle.get("المبيعات اليومية المطلوبة") ?? "", /4,600/);
  assert.match(byTitle.get("المبيعات اليومية المطلوبة") ?? "", /3,833/);
  assert.match(byTitle.get("نسبة المشتريات") ?? "", /10,000/);
  // آخر ساعة (12 منتصف الليل) تبيع كالمتوسط ← تمديد إلى 2 بعد منتصف الليل
  assert.match(byTitle.get("ساعات العمل") ?? "", /زيادة العمل ساعة إلى 2 بعد منتصف الليل/);
  assert.match(byTitle.get("ساعة الفتح") ?? "", /12 ظهراً/);
  assert.match(byTitle.get("أيام الأسبوع") ?? "", /أقوى أيامك الجمعة/);
  assert.match(byTitle.get("أيام الأسبوع") ?? "", /أضعفها الاثنين/);
  assert.equal(hourLabel(13), "1 ظهراً");
  return String(advice.length) + " نصائح";
});

check("خطة التحضير: اليوم نفسه في 13 أسبوعاً، اليوم الجاري خارج الحساب، الأسماء العربية، والبنود", () => {
  // 98 يوم عمل مكتمل: ربع الشواية 40 يومياً و80 يوم الجمعة، ونص الشواية 10 ثابتة
  const dates = Array.from({ length: 98 }, (_, i) => addDays("2026-09-03", i));
  const today = "2026-12-10"; // الخميس، يوم جارٍ ناقص: طلبان فقط حتى الآن
  const friday = (date: string) => weekdayOf(date) === 5;
  const items = [
    ...dates.flatMap((date) => [
      // الفواتير القديمة باسم فوديكس الثاني (الإنجليزي) والأحدث بالعربي — الصنف نفسه برمزه
      { date, name: date < "2026-12-01" ? "Quarter grill" : "ربع شواية", sku: "sk-1", quantity: friday(date) ? 80 : 40 },
      { date, name: "Half grill rose rice", sku: "sk-2", quantity: 10 },
      { date, name: "رز بخارى", sku: "sk-3", quantity: 60 },
    ]),
    { date: today, name: "ربع شواية", sku: "sk-1", quantity: 2 },
  ];
  const rename = renameFromProducts([
    { sku: "sk-1", name: "ربع شواية", name_localized: "Quarter grill" },
    { sku: "sk-2", name: "نص شواية روز أرز", name_localized: "Half grill rose rice" },
  ]);
  const recent = dates.slice(-14);
  const materials = [...recent.flatMap((date) => [
    { date, name: "دجاج 1000", unit: "حبه", quantity: friday(date) ? 25 : 15, cost: 150 },
    { date, name: "بخارى تحضير", unit: "كيلوجرام", quantity: 3.1, cost: 20 },
    { date, name: "افخاذ دجاج 900", unit: "حبه", quantity: 90, cost: 300 },
  ]), { date: today, name: "دجاج 1000", unit: "حبه", quantity: 1, cost: 10 }];
  const daySales = [...dates.map((date) => ({ date, sales: friday(date) ? 8000 : 5000, orders: 120 })), { date: today, sales: 200, orders: 4 }];
  const groups = [...DEFAULT_GROUPS.filter((g) => ["دجاج شواية", "دجاج على الفحم", "رز بخاري"].includes(g.name)), { name: "أفخاذ دجاج", unit: "حبة", stock: "افخاذ دجاج 900", products: [] }];
  const plan = buildPrepPlan({ target: "2026-12-11", today, openDates: daySales.map((d) => d.date), items, itemHours: [{ name: "Quarter grill", sku: "sk-1", hour: 13, quantity: 500 }, { name: "ربع شواية", sku: "sk-1", hour: 21, quantity: 300 }, { name: "Quarter grill", sku: "sk-1", hour: 16, quantity: 20 }], daySales, groups, materials, rename });
  assert.equal(plan.weekday, "الجمعة");
  assert.equal(plan.basis.yesterday, "2026-12-09", "اليوم الجاري لا يُعدّ آخر يوم");
  assert.deepEqual(plan.items.map((i) => i.name), ["ربع شواية", "رز بخارى", "نص شواية روز أرز"]);
  const quarter = plan.items[0];
  assert.equal(quarter.sameWeekday, 80);
  assert.equal(quarter.yesterday, 40);
  assert.equal(quarter.avg7, 45.7);
  // الجمعات كلها 80 والمبيعات ثابتة: لا زخم ولا تصحيح ← 80، ومع الهامش 88
  assert.equal(quarter.forecast, 80);
  assert.equal(quarter.prepare, 88);
  assert.equal(quarter.trend, "flat", "اليوم الناقص لا يصنع اتجاه نزول وهمياً");
  assert.equal(quarter.bestWeekday, "الجمعة");
  assert.deepEqual(quarter.peakHours, ["1 ظهراً", "9 مساءً"]);
  assert.equal(plan.expected.sales, 8000);
  // دجاج شواية بالحبة: 80 × 0.25 + 10 × 0.5 = 25 ← حضّر 25 والحد الأعلى 28 (+10٪)
  const grill = plan.groups[0];
  assert.deepEqual([grill.name, grill.unit, grill.prepare, grill.limit, grill.plates], ["دجاج شواية", "حبة", 25, 28, null]);
  assert.deepEqual(grill.lastSame, { date: "2026-12-04", value: 25 });
  assert.equal(grill.weeks, 13);
  assert.equal(grill.avgAll, 25);
  assert.deepEqual(grill.missing, ["حبة شواية", "نص شواية"], "الأصناف غير الموجودة تُذكر ولا تُسقط البند");
  // دجاج على الفحم بلا مبيعات: لا كمية
  assert.equal(plan.groups[1].prepare, 0);
  // رز بخاري بالكيلو: استهلاك آخر 7 أيام 21.7 كجم على 38000 ريال × 8000 = 4.57 ← 5، والحد 5.5، و60 صحناً
  const rice = plan.groups[2];
  assert.deepEqual([rice.unit, rice.prepare, rice.limit, rice.plates, rice.countUnit], ["كيلوجرام", 5, 5.5, 60, "صحن"]);
  // أفخاذ الدجاج بلا أصناف: من استهلاك المادة بالحبة — 630 حبة على 38000 ريال × 8000 = 132.6 ← 133، بلا صحون
  const thighs = plan.groups[3];
  assert.deepEqual([thighs.unit, thighs.prepare, thighs.limit, thighs.plates, thighs.lastSame, thighs.missing.length], ["حبه", 133, 146, null, null, 0]);
  assert.deepEqual(thighs.stockBasis, { yesterday: 90, avg7: 90 });
  assert.deepEqual(plan.materials.map((m) => m.name), ["افخاذ دجاج 900", "دجاج 1000", "بخارى تحضير"]);
  // رسالة مدير المطعم: البنود فقط، بالكمية والحد الأعلى وأساس الحساب
  const one = prepPlanMessages(plan, "الخبر 1");
  assert.equal(one.length, 1);
  assert.match(one[0], /خطة تحضير يوم الجمعة 2026-12-11/);
  assert.match(one[0], /\*دجاج شواية\* \(دجاج 1000\)\nحضّر: \*25 حبة\* — الحد الأعلى 28\nيوم الجمعة الماضي \(12-04\) بعنا 25 حبة · متوسط آخر 4 25 · متوسط 13 أسبوعاً 25/);
  assert.match(one[0], /حضّر: \*5 كيلوجرام\* ≈ 60 صحن — الحد الأعلى 5.5/);
  assert.match(one[0], /\*أفخاذ دجاج\* \(افخاذ دجاج 900\)\nحضّر: \*133 حبه\* — الحد الأعلى 146\nآخر يوم استُهلك 90 حبه · متوسط آخر 7 أيام 90/);
  assert.doesNotMatch(one[0], /دجاج على الفحم/);
  const many = prepPlanMessages(plan, "الخبر 1", 200);
  assert.ok(many.length > 1);
  assert.equal(roundUpForUnit(0.123, "كيلوجرام"), 0.13);
  assert.equal(roundUpForUnit(12.2, "كيلوجرام"), 13);
  return "دجاج شواية 25 حبة (الحد 28)، رز بخاري 5 كجم ≈ 60 صحناً، واليوم الجاري خارج الحساب";
});

check("خطة التحضير: التوقّع يصحّح نفسه من أخطاء الأيام السابقة ويحصر الأيام الشاذة", () => {
  const dates = Array.from({ length: 98 }, (_, i) => addDays("2026-09-03", i));
  const flat = () => 5000;
  // صنف يبيع 100 كل يوم ثم ارتفع إلى 120 في آخر 3 أسابيع: المتوسط الموزون يتأخر، والتصحيح يرفعه
  const rising = (d: string) => (d >= "2026-11-19" ? 120 : 100);
  const f = forecastSeries(rising, dates, flat, "2026-12-11");
  assert.ok(f.correctionPct > 0, "المبيعات فوق التوقّع ← تصحيح للأعلى");
  assert.ok(f.value > 110 && f.value <= 123, `التوقّع ${f.value} يقترب من المستوى الجديد`);
  assert.ok(f.errorPct !== null && f.errorPct < 20);
  // جمعة شاذة (عيد: 400 بدل 100) لا تقلب التوقّع
  const spike = (d: string) => (d === "2026-11-27" ? 400 : 100);
  assert.ok(rawForecast(spike, dates, flat, 5) < 115, "القيمة الشاذة تُحصر عند 1.6 من الوسيط");
  // سجل قديم بلا أصناف (أصفار 9 أسابيع) ثم 50 كل جمعة: الأصفار ليست مبيعات، والتوقّع 50 لا 1
  const late = (d: string) => (d >= "2026-11-05" ? 50 : d === "2026-10-23" ? 0.5 : 0);
  assert.equal(Math.round(rawForecast(late, dates, flat, 5)), 50);
  const lateF = forecastSeries(late, dates, flat, "2026-12-11");
  assert.deepEqual([Math.round(lateF.value), lateF.weeks, lateF.avgAll], [50, 5, 50]);
  // نموّ حقيقي من 25 إلى 50 في آخر 5 أسابيع: لا يُحصر عند المستوى القديم
  const grown = (d: string) => (d >= "2026-11-05" ? 50 : 25);
  assert.ok(rawForecast(grown, dates, flat, 5) > 42, "الوسيط من الأسابيع الأحدث");
  // أسبوع أخير أضعف 30٪ في المبيعات: الزخم محصور عند −10٪
  const weak = (d: string) => (d >= "2026-12-03" ? 3500 : 5000);
  assert.equal(Math.round(rawForecast(() => 100, dates, weak, 5)), 90);
  return `التوقّع ${Math.round(f.value)} بتصحيح +${f.correctionPct}٪`;
});

check("تقرير التحضير: الزيادة فوق الحد الأعلى وما لم يُبع، ومواعيد الإرسال الآلي", () => {
  const groups = [...DEFAULT_GROUPS.filter((g) => ["دجاج شواية", "دجاج على الفحم", "رز بخاري"].includes(g.name)), { name: "أفخاذ دجاج", unit: "حبة", stock: "افخاذ دجاج 900", products: [] }];
  const sent = [
    { name: "دجاج شواية", stock: "دجاج 1000", unit: "حبة", forecast: 50, prepare: 50, limit: 55, plates: null, countUnit: "حبة" },
    { name: "دجاج على الفحم", stock: "دجاج 900", unit: "حبة", forecast: 20, prepare: 20, limit: 22, plates: null, countUnit: "حبة" },
    { name: "رز بخاري", stock: "بخارى تحضير", unit: "كيلوجرام", forecast: 30, prepare: 30, limit: 33, plates: 100, countUnit: "صحن" },
    { name: "أفخاذ دجاج", stock: "افخاذ دجاج 900", unit: "حبه", forecast: 90, prepare: 90, limit: 99, plates: null, countUnit: "حبة" },
  ];
  const norm2 = (x: string) => x.replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/[إأآ]/g, "ا");
  const sold = new Map([["نص شواية روز أرز", 60], ["ربع شواية", 40], ["نص على الفحم", 50], ["رز بخارى", 90]].map(([k, v]) => [norm2(String(k)), Number(v)]));
  const stock = new Map([
    ["دجاج 1000", { consumed: 40, produced: 0, waste: 20, unit: "حبه", unitCost: 12 }],
    ["دجاج 900", { consumed: 25, produced: 0, waste: 1, unit: "حبه", unitCost: 11 }],
    [norm2("بخارى تحضير"), { consumed: 28, produced: 40, waste: 5, unit: "كيلوجرام", unitCost: 6 }],
    ["افخاذ دجاج 900", { consumed: 93, produced: 0, waste: 12, unit: "حبه", unitCost: 2 }],
  ]);
  const day = buildPrepReport({ date: "2026-12-11", groups, sent, sentTo: "صالح", sold, stock });
  const [grill, coal, rice, thighs] = day.rows;
  // أفخاذ بلا أصناف: المباع من استهلاك المخزون 93 حبة + هدر 12 = 105، الحد 99 ← زيادة 6 × 2 = 12 ريالاً
  assert.deepEqual([thighs.used, thighs.prepared, thighs.over, thighs.overCost], [93, 105, 6, 12]);
  // شواية: بيع 60×0.5 + 40×0.25 = 40، هدر 20 ← حُضّر 60، الحد 55 ← زيادة 5 حبات × 12 = 60 ريالاً
  assert.deepEqual([grill.used, grill.prepared, grill.over, grill.overCost, grill.errorPct], [40, 60, 5, 60, 25]);
  // فحم: بيع 25 فوق الحد 22 — ما بيع لا يُحسب زيادة، والهدر 1 فقط فوق المباع ← زيادة 1
  assert.deepEqual([coal.used, coal.prepared, coal.over], [25, 26, 1]);
  // أرز: أُنتج 40 كجم، الحد 33 ← زيادة 7 كجم × 6 = 42 ريالاً
  assert.deepEqual([rice.used, rice.prepared, rice.over, rice.overCost, rice.soldCount], [28, 40, 7, 42, 90]);
  assert.equal(day.overCost, 125);
  const text = prepReportMessage(day, "الخبر 1");
  assert.match(text, /\*دجاج شواية\* \(حبة\): أُرسل 50 \(الحد 55\) · بيع 40 · هدر 20 ← \*زيادة 5 حبة\* ≈ 60 ريال/);
  assert.match(text, /إجمالي زيادة التحضير: \*125 ريال\*/);
  // يوم بلا خطة مرسلة: أرقام بلا حكم
  const none = buildPrepReport({ date: "2026-12-12", groups, sent: null, sentTo: "", sold, stock });
  assert.equal(none.rows[0].over, null);
  assert.equal(none.overCost, 0);
  const month = summarizePrepReports([day, none]);
  assert.deepEqual([month.daysWithPlan, month.days, month.overCost], [1, 2, 125]);
  assert.deepEqual([month.rows[0].days, month.rows[0].used, month.rows[0].over, month.rows[0].overDays], [1, 80, 5, 1]);
  // المواعيد: خطة الغد بعد 21:00 مرة واحدة، وتبقى مستحقة بعد منتصف الليل لليوم نفسه؛ تقرير أمس بعد 09:00
  const s = { auto: true, sendTime: "21:00", lastSent: "", reportTime: "09:00", lastReport: "" };
  assert.deepEqual(prepDue(s, { minutes: 8 * 60, businessDate: "2026-12-17" }), { plan: null, report: null });
  assert.deepEqual(prepDue(s, { minutes: 9 * 60 + 5, businessDate: "2026-12-17" }), { plan: null, report: "2026-12-16" });
  assert.deepEqual(prepDue({ ...s, lastReport: "2026-12-16" }, { minutes: 21 * 60, businessDate: "2026-12-17" }), { plan: "2026-12-18", report: null });
  assert.deepEqual(prepDue({ ...s, lastReport: "2026-12-16" }, { minutes: 60, businessDate: "2026-12-17" }), { plan: "2026-12-18", report: null });
  assert.deepEqual(prepDue({ ...s, lastReport: "2026-12-16", lastSent: "2026-12-18" }, { minutes: 22 * 60, businessDate: "2026-12-17" }), { plan: null, report: null });
  assert.deepEqual(prepDue({ ...s, auto: false }, { minutes: 22 * 60, businessDate: "2026-12-17" }), { plan: null, report: null });
  return "زيادة 5 حبات شواية و7 كجم أرز و6 أفخاذ = 125 ريالاً";
});

check("تقرير الشهر: الشهر الجاري يُحمَّل نصيب أيامه من البنود الدورية، والسلف خارج المصاريف", () => {
  const st = buildStatement({
    month: "2026-12", days: 15, daysInMonth: 30, partial: true,
    sales: { gross: 57500, cash: 7500, card: 40000, delivery: 10000, discounts: 0, refunds: 0 },
    invoices: [{ supplier: "مورد", net: 20000, vatExempt: false }],
    expenses: [{ group: "salaries", name: "رواتب", amount: 10000, source: "bank", date: "2026-12-02" }],
    commissions: 0, otherIncome: [], accruals: [{ name: "إيجار المحل", monthly: 9000, keywords: [] }],
    unlinkedPayments: [], ownerDraws: 0, cardOpen: { amount: 0, count: 0 }, bankBalance: null, cashNet: 0,
    advances: [{ name: "سلفة هشام", amount: 500 }],
  });
  assert.equal(st.accruals[0].monthly, 4500);
  assert.equal(st.accruals[0].full, 9000);
  assert.equal(st.totals.operating, 50000 - 20000 - 10000 - 4500);
  assert.equal(st.flags.advancesTotal, 500);
  assert.equal(st.totals.expenses, 10000);
  return "نصيب 15 يوماً من الإيجار 4500، والسلفة خارج النتيجة";
});

/* ── التقرير ──────────────────────────────────────────────────── */

console.log("فحص نظام تقفيل الكاشير والنقدية");
console.log("=".repeat(52));
for (const line of lines) console.log(line);
console.log("");
console.log(
  failures === 0
    ? "النتيجة: كل الفحوص ناجحة."
    : "النتيجة: " + String(failures) + " فحصاً فاشلاً.",
);

if (failures > 0) process.exitCode = 1;
