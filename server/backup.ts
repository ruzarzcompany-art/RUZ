/**
 * النسخة الاحتياطية اليومية: تُنسخ كل جداول قاعدة البيانات إلى مخزن Netlify Blobs
 * (خارج قاعدة البيانات نفسها) ملفات JSON مضغوطة، ويُحتفظ بآخر 14 يوماً.
 *
 * الدالة المجدولة قصيرة العمر، فالنسخ يُنجز على دفعات: كل تشغيل يكمل من حيث
 * توقف السابق حتى تنتهي الجداول. الصور ليست في قاعدة البيانات (مخزنها مستقل)
 * فلا تدخل النسخة.
 *
 * الاسترجاع يدوي: الملفات بصيغة `التاريخ/الجدول/رقم-الدفعة.json.gz` وكل ملف
 * مصفوفة صفوف كما هي في الجدول.
 */
import { gzipSync } from "node:zlib";
import { getStore } from "@netlify/blobs";
import { sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { isoDateInZone } from "./time.js";

const STORE = "db-backups";
export const BACKUP_KEEP_DAYS = 14;
const PAGE_ROWS = 4000;
const BACKUP_TIME_ZONE = "Asia/Riyadh";
/** جداول مؤقتة لا قيمة لنسخها */
const SKIP_TABLES = new Set(["sessions", "password_reset_requests", "control_outbox"]);

export interface BackupState {
  date: string;
  startedAt: string;
  finishedAt: string | null;
  /** الجدول → عدد صفوفه المنسوخة (اكتمل) */
  done: Record<string, number>;
  /** الجدول الجاري وموضع المتابعة فيه */
  current: { table: string; offset: number; part: number } | null;
  bytes: number;
  error: string;
}

export function newState(date: string, now: Date): BackupState {
  return { date, startedAt: now.toISOString(), finishedAt: null, done: {}, current: null, bytes: 0, error: "" };
}

/** الجدول التالي الذي لم يُنسخ بعد (منطق خالص). */
export function nextTable(tables: string[], state: BackupState): string | null {
  if (state.current) return state.current.table;
  return tables.find((t) => !(t in state.done) && !SKIP_TABLES.has(t)) ?? null;
}

/** تواريخ النسخ التي تجاوزت مدة الحفظ (منطق خالص). */
export function expiredDates(dates: string[], today: string, keepDays = BACKUP_KEEP_DAYS): string[] {
  const cutoff = new Date(`${today}T00:00:00Z`).getTime() - keepDays * 24 * 3600_000;
  return dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).getTime() < cutoff);
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  const rows = (result as { rows?: unknown })?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

function store() {
  return getStore(STORE);
}

async function readState(date: string): Promise<BackupState | null> {
  return ((await store().get(`${date}/_state.json`, { type: "json" })) as BackupState | null) ?? null;
}

async function writeState(state: BackupState): Promise<void> {
  await store().setJSON(`${state.date}/_state.json`, state);
}

/**
 * ينسخ ما يسعه الوقت المتاح ثم يحفظ موضعه. يُرجع الحالة بعد هذا التشغيل؛
 * `finishedAt` غير فارغ = اكتملت نسخة اليوم.
 */
export async function runBackup(budgetMs = 20_000, now = new Date()): Promise<BackupState> {
  const started = Date.now();
  const date = isoDateInZone(now, BACKUP_TIME_ZONE);
  const state = (await readState(date)) ?? newState(date, now);
  if (state.finishedAt) return state;

  const db = getDb();
  const tables = rowsOf(
    await db.execute(sql`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`),
  ).map((r) => String(r.table_name));

  try {
    while (Date.now() - started < budgetMs) {
      const table = nextTable(tables, state);
      if (!table) {
        state.finishedAt = new Date().toISOString();
        break;
      }
      state.current ??= { table, offset: 0, part: 0 };
      const rows = rowsOf(
        await db.execute(sql`select * from ${sql.identifier(table)} order by 1 limit ${PAGE_ROWS} offset ${state.current.offset}`),
      );
      if (rows.length > 0) {
        const packed = gzipSync(Buffer.from(JSON.stringify(rows)));
        const body = packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength) as ArrayBuffer;
        await store().set(`${date}/${table}/${String(state.current.part).padStart(5, "0")}.json.gz`, body);
        state.bytes += packed.byteLength;
      }
      if (rows.length < PAGE_ROWS) {
        state.done[table] = state.current.offset + rows.length;
        state.current = null;
      } else {
        state.current = { table, offset: state.current.offset + rows.length, part: state.current.part + 1 };
      }
    }
    state.error = "";
  } catch (error) {
    state.error = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
  }
  await writeState(state);
  if (state.finishedAt) await pruneOld(date).catch(() => undefined);
  return state;
}

async function pruneOld(today: string): Promise<void> {
  const { directories } = await store().list({ directories: true });
  for (const date of expiredDates(directories.map((d) => d.replace(/\/$/, "")), today)) {
    const { blobs } = await store().list({ prefix: `${date}/` });
    for (const blob of blobs) await store().delete(blob.key);
  }
}

/** حالة آخر النسخ للعرض في شاشة الإعدادات (الأحدث أولاً). */
export async function backupHistory(limit = BACKUP_KEEP_DAYS): Promise<Array<Pick<BackupState, "date" | "finishedAt" | "bytes" | "error"> & { tables: number; rows: number }>> {
  const { directories } = await store().list({ directories: true });
  const dates = directories.map((d) => d.replace(/\/$/, "")).sort().reverse().slice(0, limit);
  const out = [];
  for (const date of dates) {
    const state = await readState(date);
    if (!state) continue;
    const counts = Object.values(state.done);
    out.push({ date, finishedAt: state.finishedAt, bytes: state.bytes, error: state.error, tables: counts.length, rows: counts.reduce((s, n) => s + n, 0) });
  }
  return out;
}
