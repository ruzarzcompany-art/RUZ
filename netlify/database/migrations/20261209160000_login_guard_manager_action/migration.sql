ALTER TABLE "employees" ADD COLUMN "login_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "login_lock_stage" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "login_locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "login_blocked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "manager_action" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "manager_action_by" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "manager_action_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "surveillance_settings" ADD COLUMN "cap_warned_date" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "ai_check" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "ai_check_note" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "manager_verdict" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "owner_verdict" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "owner_note" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "owner_verdict_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "ai_advice" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "resolution" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "violator_employee_id" integer;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "violator_name" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD CONSTRAINT "control_dispatches_violator_employee_id_employees_id_fk" FOREIGN KEY ("violator_employee_id") REFERENCES "public"."employees"("id") ON DELETE set null ON UPDATE no action;
