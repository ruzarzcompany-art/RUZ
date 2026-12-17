CREATE TABLE "prep_plans" (
	"id" serial PRIMARY KEY NOT NULL,
	"branch_id" integer NOT NULL,
	"business_date" date NOT NULL,
	"groups_json" text DEFAULT '[]' NOT NULL,
	"expected_sales" double precision DEFAULT 0 NOT NULL,
	"sent_to" text DEFAULT '' NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "prep_plans" ADD CONSTRAINT "prep_plans_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "prep_plans_branch_date_idx" ON "prep_plans" USING btree ("branch_id","business_date");--> statement-breakpoint
ALTER TABLE "finance_settings" ADD COLUMN "prep_auto" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "finance_settings" ADD COLUMN "prep_send_time" text DEFAULT '21:00' NOT NULL;--> statement-breakpoint
ALTER TABLE "finance_settings" ADD COLUMN "prep_last_sent" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "finance_settings" ADD COLUMN "prep_report_time" text DEFAULT '09:00' NOT NULL;--> statement-breakpoint
ALTER TABLE "finance_settings" ADD COLUMN "prep_last_report" text DEFAULT '' NOT NULL;
