CREATE TYPE "public"."authorisation_status" AS ENUM('PENDING', 'ACTIVE', 'REVOKED', 'EXPIRED');--> statement-breakpoint
CREATE TYPE "public"."scope_type" AS ENUM('GLOBAL', 'REGION', 'JURISDICTION', 'CASE');--> statement-breakpoint
CREATE TYPE "public"."stakeholder_role" AS ENUM('UNIT', 'ASSOCIATE', 'PT_OFFICER', 'APPELLATE_AUTHORITY', 'GIDC_ADMIN_OFFICER', 'ACCOUNTS_OFFICER', 'LEADERSHIP_AUDITOR', 'SYSTEM_ADMIN', 'HELPDESK');--> statement-breakpoint
CREATE TYPE "public"."unit_status" AS ENUM('PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'SURRENDERED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."unit_sub_role" AS ENUM('SIGNATORY', 'PAYROLL_HR', 'ACCOUNTS', 'UNIT_ADMIN');--> statement-breakpoint
CREATE TYPE "public"."user_status" AS ENUM('INVITED', 'ACTIVE', 'LOCKED', 'DISABLED');--> statement-breakpoint
CREATE TABLE "associate_authorisations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"associate_user_id" uuid NOT NULL,
	"unit_id" uuid NOT NULL,
	"services" text[] NOT NULL,
	"status" "authorisation_status" DEFAULT 'PENDING' NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"approved_by_user_id" uuid,
	"approved_at" timestamp with time zone,
	"revoked_by_user_id" uuid,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "associate_authorisations_validity_ck" CHECK ("associate_authorisations"."valid_until" > "associate_authorisations"."valid_from"),
	CONSTRAINT "associate_authorisations_approval_ck" CHECK ("associate_authorisations"."status" <> 'ACTIVE' OR ("associate_authorisations"."approved_by_user_id" IS NOT NULL AND "associate_authorisations"."approved_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_sessions_expiry_ck" CHECK ("auth_sessions"."expires_at" > "auth_sessions"."created_at")
);
--> statement-breakpoint
CREATE TABLE "officer_delegations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"from_user_id" uuid NOT NULL,
	"to_user_id" uuid NOT NULL,
	"jurisdiction_code" text NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "officer_delegations_different_users_ck" CHECK ("officer_delegations"."from_user_id" <> "officer_delegations"."to_user_id"),
	CONSTRAINT "officer_delegations_validity_ck" CHECK ("officer_delegations"."valid_until" > "officer_delegations"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "role_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "stakeholder_role" NOT NULL,
	"scope_type" "scope_type" NOT NULL,
	"scope_id" text,
	"granted_by_user_id" uuid NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"valid_from" timestamp with time zone DEFAULT now() NOT NULL,
	"valid_until" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revocation_reason" text,
	CONSTRAINT "role_grants_global_scope_ck" CHECK (("role_grants"."scope_type" = 'GLOBAL' AND "role_grants"."scope_id" IS NULL) OR ("role_grants"."scope_type" <> 'GLOBAL' AND "role_grants"."scope_id" IS NOT NULL)),
	CONSTRAINT "role_grants_validity_ck" CHECK ("role_grants"."valid_until" IS NULL OR "role_grants"."valid_until" > "role_grants"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "unit_memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"unit_id" uuid NOT NULL,
	"sub_role" "unit_sub_role" NOT NULL,
	"granted_by_user_id" uuid NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revocation_reason" text,
	CONSTRAINT "unit_memberships_expiry_after_grant_ck" CHECK ("unit_memberships"."expires_at" IS NULL OR "unit_memberships"."expires_at" > "unit_memberships"."granted_at")
);
--> statement-breakpoint
CREATE TABLE "units" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"gidc_unit_id" text NOT NULL,
	"legal_name" text NOT NULL,
	"pan_encrypted" text NOT NULL,
	"estate_code" text NOT NULL,
	"jurisdiction_code" text NOT NULL,
	"status" "unit_status" DEFAULT 'PENDING_VERIFICATION' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"username" text NOT NULL,
	"password_hash" text,
	"full_name" text NOT NULL,
	"email" text NOT NULL,
	"mobile" text NOT NULL,
	"status" "user_status" DEFAULT 'INVITED' NOT NULL,
	"failed_login_attempts" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"password_changed_at" timestamp with time zone,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_failed_login_attempts_nonnegative_ck" CHECK ("users"."failed_login_attempts" >= 0),
	CONSTRAINT "users_password_hash_for_active_users_ck" CHECK ("users"."status" <> 'ACTIVE' OR "users"."password_hash" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "associate_authorisations" ADD CONSTRAINT "associate_authorisations_associate_user_id_users_id_fk" FOREIGN KEY ("associate_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "associate_authorisations" ADD CONSTRAINT "associate_authorisations_unit_id_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."units"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "associate_authorisations" ADD CONSTRAINT "associate_authorisations_approved_by_user_id_users_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "associate_authorisations" ADD CONSTRAINT "associate_authorisations_revoked_by_user_id_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "officer_delegations" ADD CONSTRAINT "officer_delegations_from_user_id_users_id_fk" FOREIGN KEY ("from_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "officer_delegations" ADD CONSTRAINT "officer_delegations_to_user_id_users_id_fk" FOREIGN KEY ("to_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_grants" ADD CONSTRAINT "role_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_grants" ADD CONSTRAINT "role_grants_granted_by_user_id_users_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unit_memberships" ADD CONSTRAINT "unit_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unit_memberships" ADD CONSTRAINT "unit_memberships_unit_id_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."units"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unit_memberships" ADD CONSTRAINT "unit_memberships_granted_by_user_id_users_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "associate_authorisations_unit_status_idx" ON "associate_authorisations" USING btree ("unit_id","status");--> statement-breakpoint
CREATE INDEX "associate_authorisations_user_validity_idx" ON "associate_authorisations" USING btree ("associate_user_id","valid_from","valid_until");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_sessions_token_hash_uq" ON "auth_sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "auth_sessions_user_active_idx" ON "auth_sessions" USING btree ("user_id","expires_at");--> statement-breakpoint
CREATE INDEX "officer_delegations_delegate_validity_idx" ON "officer_delegations" USING btree ("to_user_id","valid_from","valid_until");--> statement-breakpoint
CREATE INDEX "role_grants_user_active_idx" ON "role_grants" USING btree ("user_id","role","valid_until");--> statement-breakpoint
CREATE INDEX "role_grants_scope_active_idx" ON "role_grants" USING btree ("scope_type","scope_id","role");--> statement-breakpoint
CREATE UNIQUE INDEX "unit_memberships_active_user_unit_uq" ON "unit_memberships" USING btree ("user_id","unit_id") WHERE "unit_memberships"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "unit_memberships_unit_role_idx" ON "unit_memberships" USING btree ("unit_id","sub_role");--> statement-breakpoint
CREATE UNIQUE INDEX "units_gidc_unit_id_lower_uq" ON "units" USING btree (lower("gidc_unit_id"));--> statement-breakpoint
CREATE INDEX "units_jurisdiction_status_idx" ON "units" USING btree ("jurisdiction_code","status");--> statement-breakpoint
CREATE UNIQUE INDEX "users_username_lower_uq" ON "users" USING btree (lower("username"));--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_uq" ON "users" USING btree (lower("email"));