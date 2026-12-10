CREATE TABLE "audit_log_entries" (
	"seq" integer PRIMARY KEY NOT NULL,
	"id" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"actor_id" text NOT NULL,
	"actor_name" text NOT NULL,
	"actor_role" text NOT NULL,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"summary" text NOT NULL,
	"source" text NOT NULL,
	"prev_hash" text NOT NULL,
	"hash" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gidc_estates" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name_en" text NOT NULL,
	"name_gu" text NOT NULL,
	"region" text NOT NULL,
	"jurisdiction_id" text NOT NULL,
	"district" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gidc_jurisdictions" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name_en" text NOT NULL,
	"name_gu" text NOT NULL,
	"region" text NOT NULL,
	"officer_user_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gidc_unit_masters" (
	"id" text PRIMARY KEY NOT NULL,
	"gidc_unit_id" text NOT NULL,
	"name" text NOT NULL,
	"estate_id" text NOT NULL,
	"plot_no" text NOT NULL,
	"jurisdiction_id" text NOT NULL,
	"pan_encrypted" text NOT NULL,
	"pan_fingerprint" text NOT NULL,
	"constitution" text NOT NULL,
	"ptrc_number" text,
	"ptec_number" text,
	"registered_headcount" integer NOT NULL,
	"address" text NOT NULL,
	"bank_account_masked" text NOT NULL,
	"ifsc" text NOT NULL,
	"authorised_signatory_name" text NOT NULL,
	"authorised_signatory_mobile" text NOT NULL,
	"authorised_signatory_email" text NOT NULL,
	"verified_first_login" boolean DEFAULT false NOT NULL,
	"status" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gidc_unit_masters_headcount_ck" CHECK ("gidc_unit_masters"."registered_headcount" >= 0),
	CONSTRAINT "gidc_unit_masters_constitution_ck" CHECK ("gidc_unit_masters"."constitution" IN ('PRIVATE_LIMITED', 'LLP', 'PARTNERSHIP', 'PROPRIETORSHIP', 'PUBLIC_LIMITED')),
	CONSTRAINT "gidc_unit_masters_status_ck" CHECK ("gidc_unit_masters"."status" IN ('ACTIVE', 'SURRENDERED', 'CANCELLED', 'PENDING_REG'))
);
--> statement-breakpoint
CREATE TABLE "unit_ledger_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"unit_id" text NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"entry_type" text NOT NULL,
	"reference_type" text NOT NULL,
	"reference_id" text NOT NULL,
	"description" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "unit_ledger_entries_type_ck" CHECK ("unit_ledger_entries"."entry_type" IN ('OPENING_BALANCE', 'CREDIT', 'DEBIT', 'ADJUSTMENT'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "audit_log_entries_id_uq" ON "audit_log_entries" USING btree ("id");--> statement-breakpoint
CREATE UNIQUE INDEX "audit_log_entries_hash_uq" ON "audit_log_entries" USING btree ("hash");--> statement-breakpoint
CREATE INDEX "audit_log_entries_actor_time_idx" ON "audit_log_entries" USING btree ("actor_id","occurred_at");--> statement-breakpoint
CREATE INDEX "audit_log_entries_entity_idx" ON "audit_log_entries" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gidc_estates_code_uq" ON "gidc_estates" USING btree ("code");--> statement-breakpoint
CREATE INDEX "gidc_estates_jurisdiction_idx" ON "gidc_estates" USING btree ("jurisdiction_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gidc_jurisdictions_code_uq" ON "gidc_jurisdictions" USING btree ("code");--> statement-breakpoint
CREATE UNIQUE INDEX "gidc_unit_masters_gidc_unit_id_uq" ON "gidc_unit_masters" USING btree ("gidc_unit_id");--> statement-breakpoint
CREATE INDEX "gidc_unit_masters_estate_status_idx" ON "gidc_unit_masters" USING btree ("estate_id","status");--> statement-breakpoint
CREATE INDEX "gidc_unit_masters_jurisdiction_status_idx" ON "gidc_unit_masters" USING btree ("jurisdiction_id","status");--> statement-breakpoint
CREATE INDEX "gidc_unit_masters_pan_fingerprint_idx" ON "gidc_unit_masters" USING btree ("pan_fingerprint");--> statement-breakpoint
CREATE INDEX "unit_ledger_entries_unit_time_idx" ON "unit_ledger_entries" USING btree ("unit_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "unit_ledger_entries_reference_uq" ON "unit_ledger_entries" USING btree ("unit_id","reference_type","reference_id","entry_type");
--> statement-breakpoint
CREATE FUNCTION reject_audit_log_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	RAISE EXCEPTION 'audit_log_entries is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_log_entries_no_update_or_delete
BEFORE UPDATE OR DELETE ON audit_log_entries
FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation();
--> statement-breakpoint
CREATE TRIGGER audit_log_entries_no_truncate
BEFORE TRUNCATE ON audit_log_entries
FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_log_mutation();