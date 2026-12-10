CREATE TABLE "certificates" (
	"id" text PRIMARY KEY NOT NULL,
	"certificate_no" text NOT NULL,
	"type" text NOT NULL,
	"unit_id" text NOT NULL,
	"unit_name" text NOT NULL,
	"application_or_ref_no" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone,
	"status" text NOT NULL,
	"qr_token" text NOT NULL,
	"payload_summary" text NOT NULL,
	CONSTRAINT "certificates_type_ck" CHECK ("certificates"."type" IN ('PTRC', 'PTEC', 'ACKNOWLEDGEMENT', 'RECEIPT')),
	CONSTRAINT "certificates_status_ck" CHECK ("certificates"."status" IN ('VALID', 'CANCELLED', 'SURRENDERED'))
);
--> statement-breakpoint
CREATE TABLE "registration_applications" (
	"id" text PRIMARY KEY NOT NULL,
	"application_no" text NOT NULL,
	"type" text NOT NULL,
	"unit_id" text NOT NULL,
	"unit_name" text NOT NULL,
	"applicant_name" text NOT NULL,
	"pan_encrypted" text NOT NULL,
	"pan_fingerprint" text NOT NULL,
	"constitution" text NOT NULL,
	"estate_id" text NOT NULL,
	"jurisdiction_id" text NOT NULL,
	"address" text NOT NULL,
	"headcount" integer NOT NULL,
	"bank_account_encrypted" text NOT NULL,
	"ifsc" text NOT NULL,
	"signatory_name" text NOT NULL,
	"documents" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text NOT NULL,
	"sla_deadline" timestamp with time zone NOT NULL,
	"assigned_officer_id" text,
	"prepared_by" text NOT NULL,
	"approved_by" text,
	"certificate_no" text,
	"qr_code_token" text,
	"timeline" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registration_applications_type_ck" CHECK ("registration_applications"."type" IN ('PTRC', 'PTEC', 'AMENDMENT', 'OWNERSHIP_CHANGE', 'SURRENDER')),
	CONSTRAINT "registration_applications_status_ck" CHECK ("registration_applications"."status" IN ('SUBMITTED', 'UNDER_SCRUTINY', 'QUERY_RAISED', 'REPLIED', 'APPROVED', 'REJECTED')),
	CONSTRAINT "registration_applications_headcount_ck" CHECK ("registration_applications"."headcount" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "certificates_certificate_no_uq" ON "certificates" USING btree ("certificate_no");--> statement-breakpoint
CREATE UNIQUE INDEX "certificates_qr_token_uq" ON "certificates" USING btree ("qr_token");--> statement-breakpoint
CREATE INDEX "certificates_unit_issued_idx" ON "certificates" USING btree ("unit_id","issued_at");--> statement-breakpoint
CREATE UNIQUE INDEX "registration_applications_application_no_uq" ON "registration_applications" USING btree ("application_no");--> statement-breakpoint
CREATE INDEX "registration_applications_unit_status_idx" ON "registration_applications" USING btree ("unit_id","status");--> statement-breakpoint
CREATE INDEX "registration_applications_jurisdiction_status_idx" ON "registration_applications" USING btree ("jurisdiction_id","status");--> statement-breakpoint
CREATE INDEX "registration_applications_pan_type_idx" ON "registration_applications" USING btree ("pan_fingerprint","type");