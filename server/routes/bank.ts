/**
 * مسارات «البنك والمطابقة» في المالية.
 *
 *   POST   /api/bank/import        رفع حركات كشف البنك (تُقرأ في المتصفح)
 *   GET    /api/bank/reconcile     المطابقة: المبيعات، المشتريات، البنود، الجهات
 *   PUT    /api/bank/rules         تثبيت أسماء الجهات وبنودها
 *   PUT    /api/bank/transactions/:id/direction  توجيه حركة واحدة (يغلب قاعدة جهتها)
 *   DELETE /api/bank/transactions  حذف حركات فترة (لإعادة الرفع)
 *   PUT    /api/bank/card-custodian  المسؤول عن البطاقة الائتمانية (العهدة عليه)
 *   PUT    /api/bank/vat-exempt    تعليم مورد «بلا ضريبة» (فواتيره لا يُزاد عليها 15٪ في مطابقة المشتريات)
 *
 * account = main (الحساب الأساسي) أو card (كشف البطاقة الائتمانية): كشفان منفصلان،
 * ولا تُقبل حركات أحدهما في الآخر.
 */

import { Router, type Response } from "express";
import { requireAuth, type AuthedRequest } from "../auth.js";
import { clientIp, recordAudit } from "../audit.js";
import { PERMISSIONS, requirePermission } from "../rbac.js";
import { asDateOnly, asId, asNumber, asString } from "../validate.js";
import { asBankAccount, BANK_CATEGORIES, deleteTransactions, importBankRows, reconcile, saveRules, setCardCustodian, setTransactionDirection, setVatExempt, type BankRowInput } from "../bank.js";
import { businessDateNow } from "../dayClose.js";
import { loadBranch } from "./surveillance.js";
import { syncBankTransfersSince } from "./finance.js";

/** بعد أي تغيير في الكشف أو قواعده: يُحدَّث «المحوّل فعلاً» في تسويات الشبكات والتطبيقات. */
const relink = (branchId: number) =>
  syncBankTransfersSince(branchId).catch((error) => {
    console.error("[bank] ربط الكشف بالتسويات:", error);
    return null;
  });

export const bankRouter = Router();

const canRead = [requireAuth, requirePermission(PERMISSIONS.settlementsRead)];
const canManage = [requireAuth, requirePermission(PERMISSIONS.settlementsManage)];

async function branchOf(req: AuthedRequest, raw: unknown) {
  return loadBranch(asId(raw) ?? req.employee?.branchId ?? null);
}

bankRouter.post("/bank/import", ...canManage, async (req: AuthedRequest, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const branch = await branchOf(req, body.branchId);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const account = asBankAccount(body.account);
  const raw = Array.isArray(body.rows) ? body.rows : [];
  const rows: BankRowInput[] = [];
  for (const r of raw.slice(0, 5000)) {
    const x = (r ?? {}) as Record<string, unknown>;
    const date = asDateOnly(x.date);
    const description = asString(x.description, 4000) ?? "";
    const credit = Math.abs(asNumber(x.credit) ?? 0);
    const debit = Math.abs(asNumber(x.debit) ?? 0);
    if (!date || (!credit && !debit)) continue;
    rows.push({ date, description, credit, debit, balance: account === "card" ? null : asNumber(x.balance), postDate: account === "card" ? asDateOnly(x.postDate) : null });
  }
  if (!rows.length) {
    res.status(400).json({
      ok: false,
      error:
        account === "card"
          ? "لم أجد عمليات في الملف. تأكد أنه كشف البطاقة الائتمانية (تاريخ العملية، المبلغ، الوصف، تاريخ القيد)."
          : "لم أجد حركات في الملف. تأكد أنه كشف الحساب (التاريخ، الوصف، دائن، مدين، الرصيد).",
    });
    return;
  }
  const result = await importBankRows(branch.id, rows, req.employee!.id, account);
  const dates = rows.map((r) => r.date).sort();
  await recordAudit({
    actorEmployeeId: req.employee!.id,
    action: "bank.import",
    entityType: "branch",
    entityId: branch.id,
    after: { ...result, account, from: dates[0], to: dates[dates.length - 1], fileName: asString(body.fileName, 200) ?? "" },
    ipAddress: clientIp(req),
  });
  if (account === "card") {
    const pending = Math.max(0, Math.round(asNumber(body.pendingSkipped) ?? 0));
    res.json({
      ok: true,
      ...result,
      account,
      from: dates[0],
      to: dates[dates.length - 1],
      message: `كشف البطاقة: أُضيفت ${result.inserted} عملية${result.skipped ? ` (وتُجوهلت ${result.skipped} مكررة رُفعت سابقاً)` : ""} من ${dates[0]} إلى ${dates[dates.length - 1]}.${pending ? ` وتُركت ${pending} عملية «غير مفوترة» حتى تُقيَّد وتظهر في الكشف القادم.` : ""}`,
    });
    return;
  }
  const linked = await relink(branch.id);
  res.json({
    ok: true,
    ...result,
    linked,
    from: dates[0],
    to: dates[dates.length - 1],
    message: `أُضيفت ${result.inserted} حركة${result.skipped ? ` (وتُجوهلت ${result.skipped} مكررة رُفعت سابقاً)` : ""} من ${dates[0]} إلى ${dates[dates.length - 1]}.${linked?.added ? ` وسُجّلت ${linked.added} دفعة تحويل آلياً في «الشبكات والتطبيقات».` : ""}`,
  });
});

bankRouter.get("/bank/reconcile", ...canRead, async (req: AuthedRequest, res: Response) => {
  const branch = await branchOf(req, req.query.branchId);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const today = businessDateNow(branch.timezone);
  const from = asDateOnly(req.query.from) ?? `${today.slice(0, 8)}01`;
  const to = asDateOnly(req.query.to) ?? today;
  const result = await reconcile(branch.id, from <= to ? from : to, from <= to ? to : from);
  res.json({ ok: true, branchId: branch.id, categoryLabels: BANK_CATEGORIES, ...result });
});

bankRouter.put("/bank/rules", ...canManage, async (req: AuthedRequest, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const branch = await branchOf(req, body.branchId);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const raw = Array.isArray(body.rules) ? body.rules : [];
  const items = raw.slice(0, 300).map((r) => {
    const x = (r ?? {}) as Record<string, unknown>;
    return {
      counterparty: (asString(x.counterparty, 120) ?? "").trim(),
      category: asString(x.category, 40) ?? "other",
      mappedName: (asString(x.mappedName, 120) ?? "").trim(),
      lagDays: Math.max(0, Math.min(30, Math.round(asNumber(x.lagDays) ?? 0))),
    };
  });
  const saved = await saveRules(branch.id, items);
  await recordAudit({
    actorEmployeeId: req.employee!.id,
    action: "bank.rules",
    entityType: "branch",
    entityId: branch.id,
    after: { items },
    ipAddress: clientIp(req),
  });
  await relink(branch.id);
  res.json({ ok: true, saved, message: `ثُبّتت ${saved} جهة.` });
});

bankRouter.put("/bank/transactions/:id/direction", ...canManage, async (req: AuthedRequest, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const branch = await branchOf(req, body.branchId);
  const id = asId(req.params.id);
  if (!branch || !id) {
    res.status(400).json({ ok: false, error: "اختر الفرع والحركة" });
    return;
  }
  // بند فارغ = إرجاع الحركة لقاعدة جهتها
  const category = (asString(body.category, 40) ?? "").trim() || null;
  const name = (asString(body.mappedName, 120) ?? "").trim();
  if (category !== null && !(category in BANK_CATEGORIES)) {
    res.status(400).json({ ok: false, error: "بند غير معروف" });
    return;
  }
  const done = await setTransactionDirection(branch.id, id, category, name);
  if (!done) {
    res.status(404).json({ ok: false, error: "الحركة غير موجودة" });
    return;
  }
  await recordAudit({
    actorEmployeeId: req.employee!.id,
    action: "bank.direction",
    entityType: "bank_transaction",
    entityId: id,
    after: { category, mappedName: name },
    ipAddress: clientIp(req),
  });
  await relink(branch.id);
  res.json({ ok: true, message: category ? "وُجّهت الحركة." : "أُعيدت الحركة لقاعدة جهتها." });
});

bankRouter.delete("/bank/transactions", ...canManage, async (req: AuthedRequest, res: Response) => {
  const branch = await branchOf(req, req.query.branchId);
  const from = asDateOnly(req.query.from);
  const to = asDateOnly(req.query.to);
  if (!branch || !from || !to) {
    res.status(400).json({ ok: false, error: "اختر الفرع والفترة" });
    return;
  }
  const account = asBankAccount(req.query.account);
  const removed = await deleteTransactions(branch.id, from, to, account);
  await recordAudit({
    actorEmployeeId: req.employee!.id,
    action: "bank.delete",
    entityType: "branch",
    entityId: branch.id,
    after: { from, to, removed, account },
    ipAddress: clientIp(req),
  });
  await relink(branch.id);
  res.json({ ok: true, removed, message: `حُذفت ${removed} ${account === "card" ? "عملية من كشف البطاقة" : "حركة"} من ${from} إلى ${to}.` });
});

bankRouter.put("/bank/card-custodian", ...canManage, async (req: AuthedRequest, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const branch = await branchOf(req, body.branchId);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const name = (asString(body.name, 120) ?? "").trim();
  await setCardCustodian(branch.id, name);
  await recordAudit({
    actorEmployeeId: req.employee!.id,
    action: "bank.card_custodian",
    entityType: "branch",
    entityId: branch.id,
    after: { name },
    ipAddress: clientIp(req),
  });
  res.json({ ok: true, message: name ? `سُجّلت البطاقة عهدةً على ${name}.` : "أُزيل اسم المسؤول عن البطاقة." });
});

bankRouter.put("/bank/vat-exempt", ...canManage, async (req: AuthedRequest, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const branch = await branchOf(req, body.branchId);
  const supplier = (asString(body.supplier, 200) ?? "").trim();
  if (!branch || !supplier) {
    res.status(400).json({ ok: false, error: "اختر الفرع والمورد" });
    return;
  }
  const exempt = body.exempt === true;
  await setVatExempt(branch.id, supplier, exempt);
  await recordAudit({
    actorEmployeeId: req.employee!.id,
    action: "bank.vat_exempt",
    entityType: "branch",
    entityId: branch.id,
    after: { supplier, exempt },
    ipAddress: clientIp(req),
  });
  res.json({ ok: true, message: exempt ? `${supplier}: فواتيره تُحسب بلا ضريبة.` : `${supplier}: فواتيره تُحسب + 15٪ ضريبة.` });
});
