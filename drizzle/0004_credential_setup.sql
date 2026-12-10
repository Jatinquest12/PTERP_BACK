CREATE TABLE "auth_credential_setup_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "auth_credential_setup_tokens_expiry_ck" CHECK ("auth_credential_setup_tokens"."expires_at" > "auth_credential_setup_tokens"."created_at")
);
--> statement-breakpoint
ALTER TABLE "auth_credential_setup_tokens" ADD CONSTRAINT "auth_credential_setup_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_credential_setup_tokens" ADD CONSTRAINT "auth_credential_setup_tokens_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "auth_credential_setup_tokens_hash_uq" ON "auth_credential_setup_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "auth_credential_setup_tokens_user_idx" ON "auth_credential_setup_tokens" USING btree ("user_id","expires_at");