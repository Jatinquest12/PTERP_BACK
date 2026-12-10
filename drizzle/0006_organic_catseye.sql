CREATE TABLE "rule_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"version" text NOT NULL,
	"effective_from" text NOT NULL,
	"effective_to" text,
	"status" text NOT NULL,
	"rule_data" jsonb NOT NULL,
	"prepared_by" text NOT NULL,
	"prepared_at" timestamp with time zone NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"change_note" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rule_versions_status_ck" CHECK ("rule_versions"."status" IN ('DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'ARCHIVED', 'REJECTED')),
	CONSTRAINT "rule_versions_effective_dates_ck" CHECK ("rule_versions"."effective_to" IS NULL OR "rule_versions"."effective_to" >= "rule_versions"."effective_from")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "rule_versions_version_uq" ON "rule_versions" USING btree ("version");--> statement-breakpoint
CREATE INDEX "rule_versions_effective_status_idx" ON "rule_versions" USING btree ("status","effective_from","effective_to");