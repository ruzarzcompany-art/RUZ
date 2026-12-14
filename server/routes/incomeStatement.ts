/**
 * التقرير الشهري (قائمة الدخل) في المالية.
 *
 *   GET /api/finance/income-statement?month=YYYY-MM   تقرير الشهر مع الشهر السابق
 *   PUT /api/finance/income-statement/accruals        البنود الدورية (إيجار، رخص عمل…)
 *   GET /api/finance/prep-plan?date=YYYY-MM-DD        خطة تحضير يوم (الافتراضي: الغد)
 *   PUT /api/finance/prep-plan/components             مكوّنات التحضير (ربع دجاج = 0.25 حبة…)
 */

import { Router, type Response } from "express";
import { requireAuth, type AuthedRequest } from "../auth.js";
import { clientIp, recordAudit } from "../audit.js";
import { businessDateNow } from "../dayClose.js";
import { incomeStatement, setReportAccruals, type Accrual } from "../incomeStatement.js";
import { PERMISSIONS, requirePermission } from "../rbac.js";
import { addDays, prepPlan, setPrepComponents, type PrepComponent } from "../salesInsights.js";
import { asDateOnly, asId, asNumber, asString } from "../validate.js";
import { loadBranch } from "./surveillance.js";

export const incomeStatementRouter = Router();

incomeStatementRouter.get("/finance/income-statement", requireAuth, requirePermission(PERMISSIONS.monthlySummaryView), async (req: AuthedRequest, res: Response) => {
  const branch = await loadBranch(asId(req.query.branchId) ?? req.employee?.branchId ?? null);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const today = businessDateNow(branch.timezone);
  const raw = String(req.query.month ?? "");
  const key = /^\d{4}-(0[1-9]|1[0-2])$/.test(raw) ? raw : today.slice(0, 7);
  const result = await incomeStatement(branch.id, Number(key.slice(0, 4)), Number(key.slice(5, 7)), today, branch.timezone);
  res.json({ ok: true, branchId: branch.id, branchName: branch.name, today, ...result });
});

incomeStatementRouter.put("/finance/income-statement/accruals", requireAuth, requirePermission(PERMISSIONS.settlementsManage), async (req: AuthedRequest, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const branch = await loadBranch(asId(body.branchId) ?? req.employee?.branchId ?? null);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const raw = Array.isArray(body.items) ? body.items : [];
  const items: Accrual[] = [];
  for (const r of raw.slice(0, 30)) {
    const x = (r ?? {}) as Record<string, unknown>;
    const name = (asString(x.name, 80) ?? "").trim();
    const monthly = Math.max(0, asNumber(x.monthly) ?? 0);
    if (!name) continue;
    const keywords = (Array.isArray(x.keywords) ? x.keywords : String(x.keywords ?? "").split(/[،,]/)).map((k) => String(k).trim().slice(0, 60)).filter(Boolean).slice(0, 10);
    items.push({ name, monthly: Math.round(monthly * 100) / 100, keywords });
  }
  await setReportAccruals(branch.id, items);
  await recordAudit({ actorEmployeeId: req.employee!.id, action: "finance.report_accruals", entityType: "branch", entityId: branch.id, after: { items }, ipAddress: clientIp(req) });
  res.json({ ok: true, message: `حُفظت ${items.length} بنداً دورياً.` });
});

incomeStatementRouter.get("/finance/prep-plan", requireAuth, requirePermission(PERMISSIONS.monthlySummaryView), async (req: AuthedRequest, res: Response) => {
  const branch = await loadBranch(asId(req.query.branchId) ?? req.employee?.branchId ?? null);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const today = businessDateNow(branch.timezone);
  const target = asDateOnly(req.query.date) ?? addDays(today, 1);
  res.json({ ok: true, branchId: branch.id, branchName: branch.name, today, ...(await prepPlan(branch.id, target, branch.timezone)) });
});

incomeStatementRouter.put("/finance/prep-plan/components", requireAuth, requirePermission(PERMISSIONS.settlementsManage), async (req: AuthedRequest, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const branch = await loadBranch(asId(body.branchId) ?? req.employee?.branchId ?? null);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const raw = Array.isArray(body.items) ? body.items : [];
  const items: PrepComponent[] = [];
  for (const r of raw.slice(0, 80)) {
    const x = (r ?? {}) as Record<string, unknown>;
    const name = (asString(x.name, 60) ?? "").trim();
    const match = (asString(x.match, 100) ?? "").trim();
    const factor = asNumber(x.factor) ?? 0;
    if (name && match && factor > 0) items.push({ name, match, factor: Math.round(factor * 1000) / 1000 });
  }
  await setPrepComponents(branch.id, items);
  await recordAudit({ actorEmployeeId: req.employee!.id, action: "finance.prep_components", entityType: "branch", entityId: branch.id, after: { items }, ipAddress: clientIp(req) });
  res.json({ ok: true, message: `حُفظ ${items.length} سطراً من مكوّنات التحضير.` });
});
