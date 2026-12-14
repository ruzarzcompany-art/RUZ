ALTER TABLE "bank_transactions" ADD COLUMN "account" text DEFAULT 'main' NOT NULL;--> statement-breakpoint
ALTER TABLE "finance_settings" ADD COLUMN "card_custodian" text DEFAULT '' NOT NULL;
