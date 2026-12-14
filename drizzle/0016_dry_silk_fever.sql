CREATE TABLE "pt_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"unit_id" text NOT NULL,
	"statement_id" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"employee_count" integer NOT NULL,
	"payment_mode" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"idempotency_key" text NOT NULL,
	"transaction_id" text NOT NULL,
	"receipt_number" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	CONSTRAINT "pt_payments_amount_ck" CHECK ("pt_payments"."amount" >= 0),
	CONSTRAINT "pt_payments_employee_count_ck" CHECK ("pt_payments"."employee_count" > 0),
	CONSTRAINT "pt_payments_status_ck" CHECK ("pt_payments"."status" IN ('PENDING', 'SUCCESS', 'FAILED')),
	CONSTRAINT "pt_payments_mode_ck" CHECK ("pt_payments"."payment_mode" IN ('UPI', 'CARD', 'NET_BANKING'))
);
--> statement-breakpoint
CREATE TABLE "pt_receipt_sequences" (
	"unit_id" text PRIMARY KEY NOT NULL,
	"next_receipt_number" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pt_receipt_sequences_next_number_ck" CHECK ("pt_receipt_sequences"."next_receipt_number" > 0)
);
--> statement-breakpoint
CREATE TABLE "pt_statement_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"unit_id" text NOT NULL,
	"statement_id" text NOT NULL,
	"line_number" integer NOT NULL,
	"employee_name" text NOT NULL,
	"pt_amount" numeric(12, 2) NOT NULL,
	"status" text DEFAULT 'UNPAID' NOT NULL,
	"payment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pt_statement_lines_pt_amount_ck" CHECK ("pt_statement_lines"."pt_amount" >= 0),
	CONSTRAINT "pt_statement_lines_status_ck" CHECK ("pt_statement_lines"."status" IN ('UNPAID', 'PENDING', 'PAID'))
);
--> statement-breakpoint
ALTER TABLE "gidc_unit_masters" ADD COLUMN "registration_mode" text DEFAULT 'GIDC' NOT NULL;--> statement-breakpoint
ALTER TABLE "pt_statement_lines" ADD CONSTRAINT "pt_statement_lines_payment_id_pt_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."pt_payments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pt_payments_unit_idempotency_uq" ON "pt_payments" USING btree ("unit_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "pt_payments_transaction_id_uq" ON "pt_payments" USING btree ("transaction_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pt_payments_receipt_number_uq" ON "pt_payments" USING btree ("receipt_number");--> statement-breakpoint
CREATE INDEX "pt_payments_unit_status_idx" ON "pt_payments" USING btree ("unit_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "pt_statement_lines_unit_statement_line_uq" ON "pt_statement_lines" USING btree ("unit_id","statement_id","line_number");--> statement-breakpoint
CREATE INDEX "pt_statement_lines_unit_statement_idx" ON "pt_statement_lines" USING btree ("unit_id","statement_id");--> statement-breakpoint
CREATE INDEX "pt_statement_lines_unit_status_idx" ON "pt_statement_lines" USING btree ("unit_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "gidc_unit_masters_demo_code_uq" ON "gidc_unit_masters" USING btree (lower("gidc_unit_id")) WHERE "gidc_unit_masters"."registration_mode" = 'DEMO';--> statement-breakpoint
CREATE UNIQUE INDEX "gidc_unit_masters_demo_name_uq" ON "gidc_unit_masters" USING btree (lower("name")) WHERE "gidc_unit_masters"."registration_mode" = 'DEMO';--> statement-breakpoint
ALTER TABLE "gidc_unit_masters" ADD CONSTRAINT "gidc_unit_masters_registration_mode_ck" CHECK ("gidc_unit_masters"."registration_mode" IN ('GIDC', 'DEMO'));