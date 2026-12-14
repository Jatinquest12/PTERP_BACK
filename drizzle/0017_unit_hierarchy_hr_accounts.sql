ALTER TYPE "public"."unit_sub_role" ADD VALUE 'HR_ADMIN';--> statement-breakpoint
ALTER TYPE "public"."unit_sub_role" ADD VALUE 'HR_EXECUTIVE';--> statement-breakpoint
ALTER TYPE "public"."unit_sub_role" ADD VALUE 'ACCOUNTS_ADMIN';--> statement-breakpoint
ALTER TYPE "public"."unit_sub_role" ADD VALUE 'ACCOUNTS_EXECUTIVE';--> statement-breakpoint
ALTER TABLE "gidc_unit_masters" DROP CONSTRAINT "gidc_unit_masters_status_ck";--> statement-breakpoint
ALTER TABLE "workflow_records" DROP CONSTRAINT "workflow_records_entity_type_ck";--> statement-breakpoint
ALTER TABLE "employee_records" ADD COLUMN "email" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "employee_records" ADD COLUMN "mobile" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "employee_records" ADD COLUMN "address" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "employee_records" ADD COLUMN "designation" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "employee_records" ADD COLUMN "department" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "gidc_unit_masters" ADD COLUMN "gst_number" text;--> statement-breakpoint
ALTER TABLE "gidc_unit_masters" ADD COLUMN "registration_date" text;--> statement-breakpoint
ALTER TABLE "unit_memberships" ADD COLUMN "department" text DEFAULT 'ADMIN' NOT NULL;--> statement-breakpoint
ALTER TABLE "unit_memberships" ADD COLUMN "permissions" text[];--> statement-breakpoint
ALTER TABLE "gidc_unit_masters" ADD CONSTRAINT "gidc_unit_masters_status_ck" CHECK ("gidc_unit_masters"."status" IN ('ACTIVE', 'INACTIVE', 'SURRENDERED', 'CANCELLED', 'PENDING_REG'));--> statement-breakpoint
ALTER TABLE "workflow_records" ADD CONSTRAINT "workflow_records_entity_type_ck" CHECK ("workflow_records"."entity_type" IN ('PT_RETURN', 'PT_STATEMENT', 'HR_PT_SUBMISSION', 'CERTIFICATE', 'CHALLAN', 'PAYMENT_EXCEPTION', 'DEMAND', 'SCRUTINY_CASE', 'REFUND_CLAIM', 'APPEAL', 'DEFAULTER', 'VAULT_DOCUMENT', 'NOTIFICATION', 'TEMPLATE', 'WORKFLOW_SLA', 'HELPDESK_TICKET'));