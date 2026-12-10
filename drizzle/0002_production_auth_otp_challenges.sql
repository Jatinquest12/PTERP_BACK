CREATE TABLE "auth_otp_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"role_grant_id" uuid NOT NULL,
	"provider_reference" text NOT NULL,
	"verification_attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "auth_otp_challenges_expiry_ck" CHECK ("auth_otp_challenges"."expires_at" > "auth_otp_challenges"."created_at"),
	CONSTRAINT "auth_otp_challenges_attempts_nonnegative_ck" CHECK ("auth_otp_challenges"."verification_attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "auth_otp_challenges" ADD CONSTRAINT "auth_otp_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_otp_challenges" ADD CONSTRAINT "auth_otp_challenges_role_grant_id_role_grants_id_fk" FOREIGN KEY ("role_grant_id") REFERENCES "public"."role_grants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_otp_challenges_user_expiry_idx" ON "auth_otp_challenges" USING btree ("user_id","expires_at");