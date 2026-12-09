ALTER TABLE "employees" ADD COLUMN "login_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "login_lock_stage" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "login_locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "login_blocked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "manager_action" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "manager_action_by" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "control_dispatches" ADD COLUMN "manager_action_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "surveillance_settings" ADD COLUMN "cap_warned_date" text DEFAULT '' NOT NULL;
