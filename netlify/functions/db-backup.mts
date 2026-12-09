import type { Config } from "@netlify/functions";
import { runBackup } from "../../server/backup.js";
import { shouldRunScheduled } from "../../server/quiet.js";

/**
 * النسخة الاحتياطية اليومية لقاعدة البيانات (server/backup.ts).
 *
 * تعمل كل 5 دقائق بين 00:00 و01:25 بتوقيت الرياض — بعد هدوء المطعم وقبل النوم
 * الليلي لقاعدة البيانات — وكل تشغيل يكمل من حيث توقف السابق حتى تكتمل النسخة،
 * ثم لا يفعل شيئاً بقية النافذة. إن لم تكتمل حتى آخر تشغيل يُبلَّغ المالك.
 */
export default async (): Promise<void> => {
  if (!(await shouldRunScheduled("db-backup"))) return;
  try {
    const now = new Date();
    const state = await runBackup(20_000, now);
    const lastRun = now.getUTCHours() === 22 && now.getUTCMinutes() >= 20;
    if (!state.finishedAt && lastRun) {
      const { notifyOwners } = await import("../../server/control.js");
      await notifyOwners(null, `⚠️ النسخة الاحتياطية لقاعدة «سِجل» ليوم ${state.date} لم تكتمل${state.error ? `: ${state.error}` : ""}. ستُعاد المحاولة غداً.`);
    }
  } catch (error) {
    console.error("[backup] فشل النسخ الاحتياطي:", error);
  }
};

export const config: Config = {
  // 21:00–22:25 UTC = 00:00–01:25 الرياض
  schedule: "*/5 21-22 * * *",
};
