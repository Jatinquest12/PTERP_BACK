CREATE TABLE "workflow_records" (
	"entity_type" text NOT NULL,
	"record_id" text NOT NULL,
	"unit_id" text,
	"jurisdiction_id" text,
	"status" text,
	"payload" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_records_entity_type_ck" CHECK ("workflow_records"."entity_type" IN ('PT_RETURN', 'CHALLAN', 'PAYMENT_EXCEPTION', 'DEMAND', 'SCRUTINY_CASE', 'REFUND_CLAIM', 'APPEAL', 'DEFAULTER', 'VAULT_DOCUMENT', 'NOTIFICATION', 'TEMPLATE', 'WORKFLOW_SLA', 'HELPDESK_TICKET'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_records_entity_id_uq" ON "workflow_records" USING btree ("entity_type","record_id");--> statement-breakpoint
CREATE INDEX "workflow_records_unit_type_idx" ON "workflow_records" USING btree ("entity_type","unit_id","status");--> statement-breakpoint
CREATE INDEX "workflow_records_jurisdiction_type_idx" ON "workflow_records" USING btree ("entity_type","jurisdiction_id","status");