ALTER TYPE "public"."unit_sub_role" ADD VALUE 'HR_VIEWER' BEFORE 'ACCOUNTS_ADMIN';--> statement-breakpoint
ALTER TYPE "public"."unit_sub_role" ADD VALUE 'ACCOUNTS_VIEWER';--> statement-breakpoint
ALTER TABLE "gidc_unit_masters" ADD COLUMN "require_unit_admin_approval" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "gidc_unit_masters" ADD COLUMN "filing_frequency" text DEFAULT 'MONTHLY' NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_pays" ADD COLUMN "financial_year" text DEFAULT '2026-27' NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_pays" ADD COLUMN "basic_pay" numeric(14, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_pays" ADD COLUMN "da_pay" numeric(14, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_pays" ADD COLUMN "hra_pay" numeric(14, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_pays" ADD COLUMN "bonus_pay" numeric(14, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_pays" ADD COLUMN "other_allowance_pay" numeric(14, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_pays" ADD COLUMN "total_salary" numeric(14, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_pays" ADD COLUMN "created_by" text DEFAULT 'system' NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_pays" ADD COLUMN "updated_by" text DEFAULT 'system' NOT NULL;