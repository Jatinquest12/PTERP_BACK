ALTER TYPE "public"."scope_type" ADD VALUE 'UNIT' BEFORE 'REGION';--> statement-breakpoint
CREATE TABLE "auth_login_activities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"username" text NOT NULL,
	"role" "stakeholder_role" NOT NULL,
	"action" text NOT NULL,
	"ip_address" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"details" text DEFAULT '' NOT NULL,
	CONSTRAINT "auth_login_activities_action_ck" CHECK ("auth_login_activities"."action" IN ('LOGIN_SUCCESS', 'LOGIN_OTP_SENT', 'LOGIN_FAILED', 'ACCESS_RECOVERY', 'LOGOUT'))
);
--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD COLUMN "role_grant_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "designation" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_login_activities" ADD CONSTRAINT "auth_login_activities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_login_activities_user_time_idx" ON "auth_login_activities" USING btree ("user_id","occurred_at");--> statement-breakpoint
CREATE INDEX "auth_login_activities_time_idx" ON "auth_login_activities" USING btree ("occurred_at");--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_role_grant_id_role_grants_id_fk" FOREIGN KEY ("role_grant_id") REFERENCES "public"."role_grants"("id") ON DELETE restrict ON UPDATE no action;