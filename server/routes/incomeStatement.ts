/**
 * التقرير الشهري (قائمة الدخل) في المالية.
 *
 *   GET /api/finance/income-statement?month=YYYY-MM   تقرير الشهر مع الشهر السابق
 *   PUT /api/finance/income-statement/accruals        البنود الدورية (إيجار، رخص عمل…)
 *   GET /api/finance/prep-plan?date=YYYY-MM-DD        خطة تحضير يوم (الافتراضي: الغد)
 *   PUT /api/finance/prep-plan/groups                 بنود التحضير (ربع شواية = 0.25 حبة…) وأوقات الإرسال الآلي
 *   POST /api/finance/prep-plan/send                  إرسال الخطة واتساب لمدير المطعم (مستلمو مستوى «مدير المطعم»)
 *   GET /api/finance/prep-report?date= | ?month=      تقرير التحضير: المرسَل مقابل المباع والمنتَج والهدر
 */

import { Router, type Response } from "express";
import { requireAuth, type AuthedRequest } from "../auth.js";
import { clientIp, recordAudit } from "../audit.js";
import { businessDateNow } from "../dayClose.js";
import { incomeStatement, setReportAccruals, type Accrual } from "../incomeStatement.js";
import { PERMISSIONS, requirePermission } from "../rbac.js";
import { whatsappConfig } from "../control.js";
import { patchPrepSettings, prepReports, prepSettings, recipientsOf, sendPrepPlan, summarizePrepReports } from "../prepReport.js";
import { addDays, prepPlan, setPrepGroups, type PrepGroup } from "../salesInsights.js";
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
  const [plan, settings] = await Promise.all([prepPlan(branch.id, target, branch.timezone, today), prepSettings(branch.id)]);
  res.json({ ok: true, branchId: branch.id, branchName: branch.name, today, ...plan, settings: { auto: settings.auto, sendTime: settings.sendTime, reportTime: settings.reportTime } });
});

incomeStatementRouter.put("/finance/prep-plan/groups", requireAuth, requirePermission(PERMISSIONS.settlementsManage), async (req: AuthedRequest, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const branch = await loadBranch(asId(body.branchId) ?? req.employee?.branchId ?? null);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  // سطور مسطّحة {group, unit, stock, product, factor}: السطور ذات اسم البند نفسه بند واحد
  const raw = Array.isArray(body.rows) ? body.rows : [];
  const groups = new Map<string, PrepGroup>();
  for (const r of raw.slice(0, 120)) {
    const x = (r ?? {}) as Record<string, unknown>;
    const name = (asString(x.group, 60) ?? "").trim();
    const product = (asString(x.product, 100) ?? "").trim();
    const factor = asNumber(x.factor) ?? 0;
    const stock = (asString(x.stock, 100) ?? "").trim();
    // سطر بلا صنف مقبول إن حُدّدت مادة المخزون: البند يُحسب من استهلاك مادته
    if (!name || (product ? !(factor > 0) : !stock)) continue;
    const g = groups.get(name) ?? { name, unit: (asString(x.unit, 20) ?? "").trim() || "حبة", stock, products: [] };
    if (!g.stock) g.stock = stock;
    if (product) g.products.push({ name: product, factor: Math.round(factor * 1000) / 1000 });
    groups.set(name, g);
  }
  const list = [...groups.values()];
  await setPrepGroups(branch.id, list);
  const auto = typeof body.auto === "boolean" ? body.auto : undefined;
  const time = (value: unknown) => (typeof value === "string" && /^([01]?\d|2[0-3]):[0-5]\d$/.test(value.trim()) ? value.trim() : undefined);
  const sendTime = time(body.sendTime);
  const reportTime = time(body.reportTime);
  if (auto !== undefined || sendTime || reportTime) await patchPrepSettings(branch.id, { ...(auto !== undefined ? { prepAuto: auto } : {}), ...(sendTime ? { prepSendTime: sendTime } : {}), ...(reportTime ? { prepReportTime: reportTime } : {}) });
  await recordAudit({ actorEmployeeId: req.employee!.id, action: "finance.prep_groups", entityType: "branch", entityId: branch.id, after: { groups: list, auto, sendTime, reportTime }, ipAddress: clientIp(req) });
  res.json({ ok: true, message: list.length ? `حُفظت ${list.length} بنود تحضير.` : "لا بنود محفوظة — تُستعمل البنود الافتراضية." });
});

incomeStatementRouter.get("/finance/prep-plan/recipients", requireAuth, requirePermission(PERMISSIONS.monthlySummaryView), async (req: AuthedRequest, res: Response) => {
  const branch = await loadBranch(asId(req.query.branchId) ?? req.employee?.branchId ?? null);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const managers = await recipientsOf(branch.id, "manager");
  res.json({ ok: true, configured: whatsappConfig().configured, managers: managers.map((m) => ({ name: m.name, phoneTail: m.phone.slice(-4) })) });
});

incomeStatementRouter.post("/finance/prep-plan/send", requireAuth, requirePermission(PERMISSIONS.settlementsManage), async (req: AuthedRequest, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const branch = await loadBranch(asId(body.branchId) ?? req.employee?.branchId ?? null);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const today = businessDateNow(branch.timezone);
  const target = asDateOnly(body.date) ?? addDays(today, 1);
  const sent = await sendPrepPlan(branch, target, today);
  await recordAudit({ actorEmployeeId: req.employee!.id, action: "finance.prep_plan_send", entityType: "branch", entityId: branch.id, after: { date: target, sentTo: sent.sentTo, failed: sent.failed, messages: sent.messages }, ipAddress: clientIp(req) });
  if (!sent.ok) {
    res.status(sent.sentTo.length || sent.failed.length ? 502 : 400).json({ ok: false, error: sent.error });
    return;
  }
  res.json({ ok: true, sentTo: sent.sentTo, failed: sent.failed, message: `أُرسلت خطة ${target} واتساب إلى ${sent.sentTo.join("، ")}${sent.failed.length ? ` — وتعذّر: ${sent.failed.join(" · ")}` : ""}.` });
});

/** تقرير التحضير: يوم (`date`) أو شهر (`month=YYYY-MM`) — المرسَل مقابل المباع والمنتَج والهدر. */
incomeStatementRouter.get("/finance/prep-report", requireAuth, requirePermission(PERMISSIONS.monthlySummaryView), async (req: AuthedRequest, res: Response) => {
  const branch = await loadBranch(asId(req.query.branchId) ?? req.employee?.branchId ?? null);
  if (!branch) {
    res.status(400).json({ ok: false, error: "اختر الفرع" });
    return;
  }
  const today = businessDateNow(branch.timezone);
  const month = String(req.query.month ?? "");
  let from: string;
  let to: string;
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    from = `${month}-01`;
    to = `${month}-${String(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate()).padStart(2, "0")}`;
  } else {
    from = to = asDateOnly(req.query.date) ?? addDays(today, -1);
  }
  const days = await prepReports(branch, from, to, today);
  res.json({ ok: true, branchName: branch.name, today, from, to, month: from === to ? null : month, days, summary: summarizePrepReports(days) });
});
