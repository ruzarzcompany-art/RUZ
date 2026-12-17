/**
 * التقرير الشهري (قائمة الدخل) في المالية.
 *
 *   GET /api/finance/income-statement?month=YYYY-MM   تقرير الشهر مع الشهر السابق
 *   PUT /api/finance/income-statement/accruals        البنود الدورية (إيجار، رخص عمل…)
 *   GET /api/finance/prep-plan?date=YYYY-MM-DD        خطة تحضير يوم (الافتراضي: الغد)
 *   PUT /api/finance/prep-plan/components             مكوّنات التحضير (ربع دجاج = 0.25 حبة…)
 *   POST /api/finance/prep-plan/send                  إرسال الخطة واتساب لمدير المطعم (مستلمو مستوى «مدير المطعم»)
 */

import { Router, type Response } from "express";
import { requireAuth, type AuthedRequest } from "../auth.js";
import { clientIp, recordAudit } from "../audit.js";
import { businessDateNow } from "../dayClose.js";
import { incomeStatement, setReportAccruals, type Accrual } from "../incomeStatement.js";
import { PERMISSIONS, requirePermission } from "../rbac.js";
import { and, eq } from "drizzle-orm";
import { getDb } from "../../db/index.js";
import { controlRecipients } from "../../db/schema.js";
import { sendWhatsapp, whatsappConfig } from "../control.js";
import { addDays, prepPlan, prepPlanMessages, setPrepComponents, type PrepComponent } from "../salesInsights.js";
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
  res.json({ ok: true, branchId: branch.id, branchName: branch.name, today, ...(await prepPlan(branch.id, target, branch.timezone, today)) });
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

/** مستلمو واتساب الفعّالون لمستوى معيّن في الفرع (من «المستلمون والتصعيد»). */
async function recipientsOf(branchId: number, tier: "manager" | "owner") {
  const rows = await getDb()
    .select({ name: controlRecipients.name, phone: controlRecipients.phone })
    .from(controlRecipients)
    .where(and(eq(controlRecipients.branchId, branchId), eq(controlRecipients.tier, tier), eq(controlRecipients.isActive, true)));
  const seen = new Set<string>();
  return rows.filter((r) => r.phone && !seen.has(r.phone) && seen.add(r.phone));
}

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
  if (!whatsappConfig().configured) {
    res.status(400).json({ ok: false, error: "واتساب غير مضبوط في البرنامج بعد." });
    return;
  }
  const managers = await recipientsOf(branch.id, "manager");
  if (!managers.length) {
    res.status(400).json({ ok: false, error: "لا يوجد مستلم بمستوى «مدير المطعم» لهذا الفرع — أضفه من «الرقابة والكاميرات» ← «المستلمون والتصعيد»." });
    return;
  }
  const today = businessDateNow(branch.timezone);
  const target = asDateOnly(body.date) ?? addDays(today, 1);
  const plan = await prepPlan(branch.id, target, branch.timezone, today);
  if (!plan.items.length) {
    res.status(400).json({ ok: false, error: "لا أصناف في الخطة لهذا اليوم — لا شيء يُرسل." });
    return;
  }
  const messages = prepPlanMessages(plan, branch.name);
  const sentTo: string[] = [];
  const failed: string[] = [];
  for (const m of managers) {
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
  await recordAudit({ actorEmployeeId: req.employee!.id, action: "finance.prep_plan_send", entityType: "branch", entityId: branch.id, after: { date: target, sentTo, failed, messages: messages.length }, ipAddress: clientIp(req) });
  if (!sentTo.length) {
    res.status(502).json({ ok: false, error: `تعذّر الإرسال: ${failed.join(" · ")}`.slice(0, 400) });
    return;
  }
  res.json({ ok: true, sentTo, failed, message: `أُرسلت خطة ${target} واتساب إلى ${sentTo.join("، ")}${failed.length ? ` — وتعذّر: ${failed.join(" · ")}` : ""}.` });
});
