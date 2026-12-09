/**
 * فحص ذاتي (بلا قاعدة بيانات ولا شبكة) لقفل الدخول المتدرّج، توجيه التنبيهات،
 * إجراء المدير، التعلّم من التصنيف، حد التكلفة، والنسخة الاحتياطية:
 *   npm run test:guard
 */
import assert from "node:assert/strict";
import { afterFailure, checkLogin, CLEAR_GUARD, type GuardState } from "../server/loginGuard.ts";
import { ROUTES, VIOLATION_ACK_MINUTES, learnedUnimportant, managerActionCell, managerActionStats, needsManagerAction } from "../server/control.ts";
import { capNearlyReached } from "../server/vision.ts";
import { expiredDates, newState, nextTable } from "../server/backup.ts";

/* ── قفل الدخول: 5 → 5 د، 5 → 10 د، 5 → مراجعة المالك ── */
let now = new Date("2026-12-09T12:00:00Z");
let state: GuardState = { ...CLEAR_GUARD };
const fail = (times: number) => {
  for (let i = 0; i < times; i += 1) state = afterFailure(state, now);
};
const minutesLeft = () => {
  const verdict = checkLogin(state, now);
  return verdict.allowed ? 0 : verdict.reason === "locked" ? verdict.minutes : -1;
};

fail(4);
assert.equal(checkLogin(state, now).allowed, true, "4 محاولات: لا قفل");
fail(1);
assert.equal(minutesLeft(), 5, "المحاولة الخامسة: قفل 5 دقائق");
now = new Date(now.getTime() + 4 * 60_000);
assert.equal(minutesLeft(), 1, "ما زال مقفلاً قبل انقضاء المدة");
now = new Date(now.getTime() + 61_000);
assert.equal(checkLogin(state, now).allowed, true, "انقضت الدقائق الخمس");
fail(4);
assert.equal(checkLogin(state, now).allowed, true);
fail(1);
assert.equal(minutesLeft(), 10, "خمس أخرى: قفل 10 دقائق");
now = new Date(now.getTime() + 10 * 60_000 + 1000);
assert.equal(checkLogin(state, now).allowed, true);
fail(5);
assert.equal(state.loginBlocked, true, "خمس ثالثة: موقوف لمراجعة المالك");
assert.equal(minutesLeft(), -1);
now = new Date(now.getTime() + 24 * 3600_000);
assert.equal(checkLogin(state, now).allowed, false, "الإيقاف لا ينقضي بالوقت");
assert.equal(checkLogin({ ...CLEAR_GUARD }, now).allowed, true, "فكّ القفل يعيد الدخول");

/* ── التوجيه ── */
for (const type of ["dirty_table", "table_complaint", "customer_wait", "cashier_queue"]) {
  assert.equal(ROUTES[type].first, "staff", `${type}: يبدأ بالموظف`);
  assert.equal(ROUTES[type].escalate, true, `${type}: يُصعَّد للمدير`);
}
for (const type of ["staff_phone", "station_left", "staff_gathering", "hygiene"]) {
  assert.equal(ROUTES[type].first, "manager", `${type}: يبدأ بالمدير`);
  assert.equal(ROUTES[type].escalate, true, `${type}: يُصعَّد للمالك`);
  assert.equal(ROUTES[type].minor, undefined, `${type}: يُرسل دائماً`);
  assert.equal(needsManagerAction(type), true);
}
for (const type of ["drawer_no_sale", "cash_difference"]) {
  assert.equal(ROUTES[type].first, "owner");
  assert.deepEqual(ROUTES[type].also, ["manager"], `${type}: المالك والمدير معاً`);
  assert.equal(needsManagerAction(type), true);
}
assert.equal(VIOLATION_ACK_MINUTES, 30);

/* ── إجراء المدير في ملف اليوم ── */
const blank = { managerAction: "", managerActionBy: "", ackNote: "", ackByName: "", ackTier: "" };
assert.equal(managerActionCell("drawer_no_sale", blank).state, "missing");
assert.equal(managerActionCell("drawer_no_sale", undefined).state, "missing");
assert.equal(managerActionCell("dirty_table", blank).state, "none");
const done = managerActionCell("drawer_no_sale", { ...blank, managerAction: "راجعت المقطع وخصمت الفرق", managerActionBy: "خالد" });
assert.equal(done.state, "done");
assert.match(done.text, /خصمت الفرق — خالد/);
const stats = managerActionStats(
  [
    { id: 1, alertType: "drawer_no_sale" },
    { id: 2, alertType: "staff_phone" },
    { id: 3, alertType: "dirty_table" },
  ],
  new Map([[1, { ...blank, managerAction: "تم" }]]),
);
assert.deepEqual(stats, { required: 2, recorded: 1, missing: 1, drawer: 1 });

/* ── التعلّم من التصنيف ── */
assert.equal(learnedUnimportant("dirty_table", 10, 9), true, "استُبعد 90٪: يُكتم");
assert.equal(learnedUnimportant("dirty_table", 7, 7), false, "أقل من 8 مراجعات: لا حكم");
assert.equal(learnedUnimportant("dirty_table", 10, 7), false, "70٪ لا تكفي");
assert.equal(learnedUnimportant("drawer_no_sale", 50, 50), false, "الدرج لا يُكتم أبداً");
assert.equal(learnedUnimportant("staff_phone", 50, 50), false, "ما يتطلب إجراء المدير لا يُكتم");
assert.equal(learnedUnimportant("order_no_invoice", 50, 50), false, "الحالات الكبيرة لا تُكتم");

/* ── حد التكلفة ── */
assert.equal(capNearlyReached(79, 100), false);
assert.equal(capNearlyReached(80, 100), true);
assert.equal(capNearlyReached(100, 100), false, "عند الحد: تنبيه البلوغ لا تنبيه الاقتراب");
assert.equal(capNearlyReached(500, 0), false, "بلا حد");

/* ── النسخة الاحتياطية ── */
const backup = newState("2026-12-09", now);
assert.equal(nextTable(["branches", "employees", "sessions"], backup), "branches");
backup.done.branches = 1;
assert.equal(nextTable(["branches", "employees", "sessions"], backup), "employees");
backup.current = { table: "employees", offset: 4000, part: 1 };
assert.equal(nextTable(["branches", "employees", "sessions"], backup), "employees", "يكمل الجدول الجاري");
backup.current = null;
backup.done.employees = 12;
assert.equal(nextTable(["branches", "employees", "sessions"], backup), null, "الجلسات لا تُنسخ");
assert.deepEqual(expiredDates(["2026-11-24", "2026-11-25", "2026-12-08", "junk"], "2026-12-09"), ["2026-11-24"]);

console.log("guard selftest: OK");
