/**
 * فحص ذاتي لمسار «فواتير الخصم» على قاعدة بيانات Postgres محلية طُبّقت عليها
 * الهجرات (DATABASE_URL). يتحقق من: ترقيم الكاميرات عند الجهاز، تسليم المهمة مرة
 * واحدة، حفظ اللقطات، وظهور الفاتورة في الشيت.
 *
 *   DATABASE_URL=postgres://… npm run test:evidence
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { branches, surveillanceCameras, surveillanceEvidence, surveillancePosEvents } from "../db/schema.js";
import { patchControlSettings } from "../server/control.js";
import { edgeConfig, savePreview } from "../server/edge.js";
import {
  agentKey,
  backfillEvidence,
  cameraForAgentNumber,
  evidenceFrames,
  evidenceJobs,
  ingestEvidence,
  listEvidence,
  parseCameraList,
  queueEvidence,
  retryEvidence,
} from "../server/evidence.js";

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 7), Buffer.from([0xff, 0xd9])]).toString("base64");

// منطق بلا قاعدة بيانات
assert.equal(agentKey({ cameraNumber: "4", agentNumber: "12" }), "12");
assert.equal(agentKey({ cameraNumber: "4", agentNumber: "" }), "4");
assert.deepEqual(parseCameraList("2، 4 ,6,,2"), ["2", "4", "6"]);
const sample = [
  { cameraNumber: "4", agentNumber: "12" },
  { cameraNumber: "12", agentNumber: "5" },
  { cameraNumber: "2", agentNumber: "" },
];
assert.equal(cameraForAgentNumber(sample, "12")?.cameraNumber, "4", "رقم الجهاز 12 هو الكاميرا 4 في سِجل");
assert.equal(cameraForAgentNumber(sample, "CAM-05")?.cameraNumber, "12");
assert.equal(cameraForAgentNumber(sample, "2")?.cameraNumber, "2");
assert.equal(cameraForAgentNumber(sample, "9"), undefined);

const db = getDb();
const [branch] = await db.select().from(branches).where(eq(branches.code, "BR-001"));
assert.ok(branch, "الفرع BR-001 غير موجود في قاعدة الفحص");

await patchControlSettings(branch.id, { evidenceCameras: "2,4,6" });

// الجهاز يرى الكاميرات بأرقام قنواته
const config = await edgeConfig(branch);
assert.ok(Array.isArray(config.cameras));

const at = new Date(Date.now() - 6 * 60_000);
const [pos] = await db
  .insert(surveillancePosEvents)
  .values({ branchId: branch.id, eventType: "discount", occurredAt: at, cashierName: "كاشير الفحص", amount: 15, orderRef: "INV-TEST", source: "foodics" })
  .returning();

const input = { posEventId: pos.id, invoiceRef: "INV-TEST", orderNumber: "42", occurredAt: at, cashierEmployeeId: null, cashierName: "كاشير الفحص", amount: 15, total: 85 };
assert.equal(await queueEvidence(branch, input), true);
assert.equal(await queueEvidence(branch, input), false, "لا يتكرر صف الفاتورة");

const jobs = await evidenceJobs(branch.id);
const job = jobs.find((j) => j.at === at.toISOString());
assert.ok(job, "المهمة تُسلَّم للجهاز");
assert.deepEqual(job.cameras, ["2", "12", "6"], "كاميرات سِجل 2 و4 و6 = قنوات 2 و12 و6");
assert.equal((await evidenceJobs(branch.id)).some((j) => j.id === job.id), false, "لا تُسلَّم مرتين قبل مهلة الإعادة");

// رد بلا لقطات: تبقى معلّقة مع سبب
assert.deepEqual(await ingestEvidence(branch, { jobId: job.id, shots: [], error: "لا تسجيل" }), { ok: true, type: "evidence", saved: 0 });
let [row] = await db.select().from(surveillanceEvidence).where(eq(surveillanceEvidence.id, job.id));
assert.equal(row.status, "pending");
assert.equal(row.error, "لا تسجيل");

// لقطات صالحة من قناتين + واحدة مجهولة تُهمل
const result = await ingestEvidence(branch, {
  jobId: job.id,
  shots: [
    { cameraNumber: "2", image: jpeg, at: at.toISOString() },
    { cameraNumber: "12", image: jpeg, at: new Date(at.getTime() - 12_000).toISOString() },
    { cameraNumber: "99", image: jpeg },
    { cameraNumber: "6", image: "not-an-image" },
  ],
});
assert.equal(result.saved, 2);
[row] = await db.select().from(surveillanceEvidence).where(eq(surveillanceEvidence.id, job.id));
assert.equal(row.status, "done");
assert.equal(row.frameIds.length, 2);

// الجهاز يرسل كل كاميرا في طلب مستقل: الطلب الثاني يُضاف للمهمة نفسها، والمكرّر يُهمل
const second = await ingestEvidence(branch, {
  jobId: job.id,
  shots: [
    { cameraNumber: "6", image: jpeg, at: at.toISOString() },
    { cameraNumber: "2", image: jpeg, at: at.toISOString() },
  ],
});
assert.equal(second.saved, 1, "تُحفظ لقطة الكاميرا الجديدة وتُهمل المكرّرة");
[row] = await db.select().from(surveillanceEvidence).where(eq(surveillanceEvidence.id, job.id));
assert.equal(row.frameIds.length, 3);

const frames = await evidenceFrames(branch.id, job.id);
assert.equal(frames.length, 3);
assert.ok(frames.some((f) => f.caption?.startsWith("كاميرا 4")), "لقطة القناة 12 تُنسب للكاميرا 4");
assert.ok(frames.every((f) => f.image.startsWith("data:image/jpeg;base64,")));

const sheet = await listEvidence(branch.id, new Date(at.getTime() - 3600_000), new Date(Date.now() + 60_000));
const invoice = sheet.invoices.find((i) => i.id === job.id);
assert.ok(invoice);
assert.equal(invoice.invoiceRef, "INV-TEST");
assert.equal(invoice.orderNumber, "42");
assert.equal(invoice.shots, 3);
assert.equal(invoice.status, "done");
assert.ok(sheet.cashiers.some((c) => c.cashier === "كاشير الفحص" && c.amount >= 15));
assert.equal(await retryEvidence(branch.id, job.id), "اللقطات محفوظة لهذه الفاتورة");

// فاتورة قديمة: تُسجَّل في الشيت بلا طلب لقطات
const old = new Date(Date.now() - 72 * 3600_000);
const [oldPos] = await db
  .insert(surveillancePosEvents)
  .values({ branchId: branch.id, eventType: "discount", occurredAt: old, amount: 5, orderRef: "INV-OLD", source: "foodics" })
  .returning();
await queueEvidence(branch, { ...input, posEventId: oldPos.id, invoiceRef: "INV-OLD", occurredAt: old });
const [oldRow] = await db.select().from(surveillanceEvidence).where(eq(surveillanceEvidence.posEventId, oldPos.id));
assert.equal(oldRow.status, "failed");

// سحب لقطات فواتير سابقة: فاتورة بلا صف تُضاف، والفاشلة والناقصة كاميراتٍ تُعاد، والمكتملة تُترك
const past = new Date(Date.now() - 5 * 24 * 3600_000);
const [pastPos] = await db
  .insert(surveillancePosEvents)
  .values({ branchId: branch.id, eventType: "discount", occurredAt: past, cashierName: "كاشير سابق", amount: 9, orderRef: "INV-PAST", source: "foodics" })
  .returning();
const window = { start: new Date(past.getTime() - 3600_000), end: new Date(past.getTime() + 3600_000) };
const first = await backfillEvidence(branch, window.start, window.end);
assert.ok(!("error" in first));
assert.deepEqual([first.added, first.requeued, first.total], [1, 0, 1]);
const pastJob = (await evidenceJobs(branch.id)).find((j) => j.at === past.toISOString());
assert.ok(pastJob, "فاتورة قبل 5 أيام تُسلَّم للجهاز بعد طلب السحب");
// وصلت كاميرا واحدة فقط ← السحب التالي يعيد طلبها للكاميرات الناقصة
await ingestEvidence(branch, { jobId: pastJob.id, shots: [{ cameraNumber: "2", image: jpeg, at: past.toISOString() }] });
const again = await backfillEvidence(branch, window.start, window.end);
assert.ok(!("error" in again));
assert.deepEqual([again.added, again.requeued, again.complete], [0, 1, 0]);
await db.update(surveillanceEvidence).set({ lastTriedAt: null }).where(eq(surveillanceEvidence.id, pastJob.id));
assert.ok((await evidenceJobs(branch.id)).some((j) => j.id === pastJob.id));
const rest = await ingestEvidence(branch, {
  jobId: pastJob.id,
  shots: [
    { cameraNumber: "2", image: jpeg, at: past.toISOString() },
    { cameraNumber: "12", image: jpeg, at: past.toISOString() },
    { cameraNumber: "6", image: jpeg, at: past.toISOString() },
  ],
});
assert.equal(rest.saved, 2, "تُضاف الكاميرتان الناقصتان ولا تتكرر لقطة الكاشير");
const doneNow = await backfillEvidence(branch, window.start, window.end);
assert.ok(!("error" in doneNow));
assert.deepEqual([doneNow.added, doneNow.requeued, doneNow.complete], [0, 0, 1]);
void pastPos;

// لقطة المعاينة من الجهاز برقم القناة تصل الكاميرا الصحيحة
const [cam4] = await db.select().from(surveillanceCameras).where(eq(surveillanceCameras.agentNumber, "12"));
if (cam4) {
  assert.equal(await savePreview(branch, "12", jpeg), true);
  const [after] = await db.select().from(surveillanceCameras).where(eq(surveillanceCameras.id, cam4.id));
  assert.ok(after.lastFrameAt, "معاينة القناة 12 تُحدّث الكاميرا 4");
}

console.log("✓ فحص فواتير الخصم نجح");
process.exit(0);
