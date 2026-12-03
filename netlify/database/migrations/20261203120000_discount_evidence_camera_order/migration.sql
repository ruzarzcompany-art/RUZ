ALTER TABLE "surveillance_cameras" ADD COLUMN "agent_number" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "foodics_orders" ADD COLUMN "order_number" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_settings" ADD COLUMN "evidence_cameras" text DEFAULT '2,4,6' NOT NULL;--> statement-breakpoint
CREATE TABLE "surveillance_evidence" (
	"id" serial PRIMARY KEY,
	"branch_id" integer NOT NULL,
	"kind" text DEFAULT 'discount' NOT NULL,
	"pos_event_id" integer,
	"invoice_ref" text DEFAULT '' NOT NULL,
	"order_number" text DEFAULT '' NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"cashier_employee_id" integer,
	"cashier_name" text DEFAULT '' NOT NULL,
	"amount" double precision DEFAULT 0 NOT NULL,
	"total" double precision DEFAULT 0 NOT NULL,
	"camera_numbers" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_tried_at" timestamp with time zone,
	"error" text DEFAULT '' NOT NULL,
	"frame_ids" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"done_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "surveillance_evidence" ADD CONSTRAINT "surveillance_evidence_branch_id_branches_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "surveillance_evidence" ADD CONSTRAINT "surveillance_evidence_pos_event_id_fkey" FOREIGN KEY ("pos_event_id") REFERENCES "surveillance_pos_events"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "surveillance_evidence" ADD CONSTRAINT "surveillance_evidence_cashier_employee_id_employees_id_fkey" FOREIGN KEY ("cashier_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "surveillance_evidence_pos_event_idx" ON "surveillance_evidence" ("pos_event_id");--> statement-breakpoint
CREATE INDEX "surveillance_evidence_branch_time_idx" ON "surveillance_evidence" ("branch_id","occurred_at");--> statement-breakpoint
CREATE INDEX "surveillance_evidence_branch_status_idx" ON "surveillance_evidence" ("branch_id","status");--> statement-breakpoint
-- ترتيب المالك للكاميرات (3 ديسمبر 2026): الرقم المعروض في «سِجل» يصير ترتيبه هو،
-- ورقم القناة في جهاز التسجيل يُحفظ في agent_number فلا يتغيّر شيء عند جهاز التحليل.
-- الخطوة الأولى تحفظ القناة لكل كاميرات الفرع (رقمها الحالي = قناتها).
UPDATE "surveillance_cameras" SET "agent_number" = "camera_number"
WHERE "agent_number" = '' AND "branch_id" IN (SELECT "id" FROM "branches" WHERE "code" = 'BR-001');--> statement-breakpoint
-- قنوات المطبخ 12 و14 و16 موصولة بجهاز التسجيل لكنها لم تكن مسجّلة في «سِجل»: تُضاف
-- (بلا كشف آلي) لتدخل في الترتيب وتُؤخذ منها لقطات فواتير الخصم.
INSERT INTO "surveillance_cameras" ("branch_id", "camera_number", "agent_number", "zone")
SELECT b."id", v.n, v.n, 'kitchen'
FROM "branches" b CROSS JOIN (VALUES ('12'), ('14'), ('16')) AS v(n)
WHERE b."code" = 'BR-001'
  AND NOT EXISTS (
    SELECT 1 FROM "surveillance_cameras" c WHERE c."branch_id" = b."id" AND c."camera_number" = v.n
  );--> statement-breakpoint
-- رقم مؤقت حتى لا يتصادم الفهرس الفريد أثناء إعادة الترقيم
UPDATE "surveillance_cameras" SET "camera_number" = 'tmp-' || "camera_number"
WHERE "agent_number" IN ('4','5','7','9','10','11','12','13','14','15','16')
  AND "branch_id" IN (SELECT "id" FROM "branches" WHERE "code" = 'BR-001');--> statement-breakpoint
UPDATE "surveillance_cameras" SET
  "camera_number" = CASE "agent_number"
    WHEN '12' THEN '4' WHEN '14' THEN '5' WHEN '16' THEN '7' WHEN '11' THEN '9'
    WHEN '4' THEN '10' WHEN '9' THEN '11' WHEN '5' THEN '12' WHEN '10' THEN '13'
    WHEN '7' THEN '14' WHEN '13' THEN '15' WHEN '15' THEN '16' END
WHERE "agent_number" IN ('4','5','7','9','10','11','12','13','14','15','16')
  AND "branch_id" IN (SELECT "id" FROM "branches" WHERE "code" = 'BR-001');--> statement-breakpoint
UPDATE "surveillance_cameras" SET
  "name" = CASE "agent_number"
    WHEN '1' THEN 'كاميرا 1 — بوابة المطبخ الأمامية'
    WHEN '2' THEN 'كاميرا 2 — الكاشير'
    WHEN '3' THEN 'كاميرا 3 — الاستلام وثلاجة المشروبات'
    WHEN '12' THEN 'كاميرا 4 — المطبخ عند الباب'
    WHEN '14' THEN 'كاميرا 5 — التجهيز والتغليف'
    WHEN '6' THEN 'كاميرا 6 — خط الطبخ والقلاية'
    WHEN '16' THEN 'كاميرا 7 — الأفران'
    WHEN '8' THEN 'كاميرا 8 — التحضير'
    WHEN '11' THEN 'كاميرا 9 — الحوش الخلفي والغاز'
    WHEN '4' THEN 'كاميرا 10 — مدخل الزبائن'
    WHEN '9' THEN 'كاميرا 11 — الصالة عند القواطع'
    WHEN '5' THEN 'كاميرا 12 — الصالة: صف الطاولات'
    WHEN '10' THEN 'كاميرا 13 — الصالة'
    WHEN '7' THEN 'كاميرا 14 — الخارج والمواقف'
    WHEN '13' THEN 'كاميرا 15 — غير موصولة'
    WHEN '15' THEN 'كاميرا 16 — غير موصولة'
    ELSE "name" END
WHERE "branch_id" IN (SELECT "id" FROM "branches" WHERE "code" = 'BR-001');
