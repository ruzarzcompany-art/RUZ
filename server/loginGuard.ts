/**
 * حماية الدخول من تخمين كلمة المرور — قفل متدرّج لكل حساب:
 *   5 محاولات خاطئة  → قفل 5 دقائق
 *   5 محاولات أخرى   → قفل 10 دقائق
 *   5 محاولات أخرى   → إيقاف الحساب حتى يراجعه المالك ويفكّه من شاشة الموظفين
 * الدخول الناجح يصفّر العدّاد. استعادة كلمة المرور بالرمز تفكّ القفل المؤقت دائماً،
 * وتفكّ الإيقاف لمن يملك صلاحية إدارة الموظفين فقط (المالك).
 */
import { eq } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { employees } from "../db/schema.js";

export const ATTEMPTS_PER_STAGE = 5;
/** مدة القفل بالدقائق بعد كل مرحلة؛ ما بعدها = مراجعة المالك. */
export const LOCK_MINUTES = [5, 10];

export interface GuardState {
  loginFailures: number;
  loginLockStage: number;
  loginLockedUntil: Date | null;
  loginBlocked: boolean;
}

export type Verdict =
  | { allowed: true }
  | { allowed: false; reason: "locked"; minutes: number }
  | { allowed: false; reason: "blocked" };

/** هل يُسمح بمحاولة دخول الآن؟ (منطق خالص بلا قاعدة بيانات) */
export function checkLogin(state: GuardState, now: Date): Verdict {
  if (state.loginBlocked) return { allowed: false, reason: "blocked" };
  if (state.loginLockedUntil && state.loginLockedUntil.getTime() > now.getTime()) {
    return { allowed: false, reason: "locked", minutes: Math.max(1, Math.ceil((state.loginLockedUntil.getTime() - now.getTime()) / 60_000)) };
  }
  return { allowed: true };
}

/** الحالة بعد محاولة خاطئة (منطق خالص). */
export function afterFailure(state: GuardState, now: Date): GuardState {
  const failures = state.loginFailures + 1;
  if (failures < ATTEMPTS_PER_STAGE) return { ...state, loginFailures: failures };
  const stage = state.loginLockStage + 1;
  const minutes = LOCK_MINUTES[stage - 1];
  if (minutes === undefined) return { loginFailures: 0, loginLockStage: stage, loginLockedUntil: null, loginBlocked: true };
  return { loginFailures: 0, loginLockStage: stage, loginLockedUntil: new Date(now.getTime() + minutes * 60_000), loginBlocked: false };
}

export const CLEAR_GUARD: GuardState = { loginFailures: 0, loginLockStage: 0, loginLockedUntil: null, loginBlocked: false };

export function lockMessage(verdict: Exclude<Verdict, { allowed: true }>): string {
  return verdict.reason === "blocked"
    ? "أُوقف الدخول لهذا الحساب بعد محاولات خاطئة متكررة. راجع المالك لفكّ القفل. (المالك: استعد كلمة المرور من «نسيت كلمة المرور» ويصلك الرمز على واتساب.)"
    : `محاولات خاطئة كثيرة. حاول بعد ${verdict.minutes} دقيقة.`;
}

type EmployeeRow = typeof employees.$inferSelect;

/** يسجّل محاولة خاطئة ويُرجع الحكم الجديد؛ يُبلّغ المالك على واتساب عند الإيقاف. */
export async function recordFailure(employee: EmployeeRow, ipAddress: string): Promise<GuardState> {
  const next = afterFailure(employee, new Date());
  await getDb().update(employees).set(next).where(eq(employees.id, employee.id));
  if (next.loginBlocked && !employee.loginBlocked) {
    await notifyOwner(employee, ipAddress).catch((error) =>
      console.error("[login] تعذّر إبلاغ المالك بإيقاف الحساب:", error instanceof Error ? error.message : error),
    );
  }
  return next;
}

export async function clearGuard(employeeId: number): Promise<void> {
  await getDb().update(employees).set(CLEAR_GUARD).where(eq(employees.id, employeeId));
}

async function notifyOwner(employee: EmployeeRow, ipAddress: string): Promise<void> {
  // استيراد متأخر: control.ts يستورد وحدات كثيرة لا يحتاجها مسار الدخول العادي
  const { notifyOwners } = await import("./control.js");
  const text = [
    "🔒 إيقاف حساب في «سِجل»",
    `${employee.fullName} (${employee.employeeCode}) — 15 محاولة دخول خاطئة متتالية.`,
    ipAddress ? `آخر عنوان: ${ipAddress}` : "",
    "الحساب موقوف حتى تراجعه: الموظفون ← ملف الموظف ← «فكّ قفل الدخول».",
    "إن لم يكن الموظف هو من حاول، غيّر كلمة مروره قبل فكّ القفل.",
  ]
    .filter(Boolean)
    .join("\n");
  await notifyOwners(employee.branchId ?? null, text);
}
