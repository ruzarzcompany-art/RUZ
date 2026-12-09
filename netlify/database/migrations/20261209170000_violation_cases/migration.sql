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
