CREATE TABLE "employee_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"changed_by" text NOT NULL,
	"summary" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "employee_records" (
	"id" text PRIMARY KEY NOT NULL,
	"unit_id" text NOT NULL,
	"emp_code" text NOT NULL,
	"name" text NOT NULL,
	"gender" text NOT NULL,
	"pan_encrypted" text NOT NULL,
	"pan_fingerprint" text NOT NULL,
	"joining_date" text NOT NULL,
	"leaving_date" text,
	"basic_pay" numeric(14, 2) NOT NULL,
	"da_pay" numeric(14, 2) NOT NULL,
	"hra_pay" numeric(14, 2) NOT NULL,
	"bonus_pay" numeric(14, 2) NOT NULL,
	"other_allowance_pay" numeric(14, 2) NOT NULL,
	"exemption_category" text NOT NULL,
	"exemption_doc_ref" text,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_records_gender_ck" CHECK ("employee_records"."gender" IN ('MALE', 'FEMALE', 'OTHER')),
	CONSTRAINT "employee_records_status_ck" CHECK ("employee_records"."status" IN ('ACTIVE', 'INACTIVE')),
	CONSTRAINT "employee_records_nonnegative_pay_ck" CHECK ("employee_records"."basic_pay" >= 0 AND "employee_records"."da_pay" >= 0 AND "employee_records"."hra_pay" >= 0 AND "employee_records"."bonus_pay" >= 0 AND "employee_records"."other_allowance_pay" >= 0)
);
--> statement-breakpoint
CREATE TABLE "monthly_pays" (
	"id" text PRIMARY KEY NOT NULL,
	"unit_id" text NOT NULL,
	"period" text NOT NULL,
	"employee_id" text NOT NULL,
	"gross_pay" numeric(14, 2) NOT NULL,
	"pt_liable_pay" numeric(14, 2) NOT NULL,
	"arrears" numeric(14, 2) NOT NULL,
	"lop_days" integer NOT NULL,
	"total_days_in_month" integer NOT NULL,
	"exemption_code" text NOT NULL,
	"exemption_doc_ref" text,
	"computed_pt" numeric(14, 2) NOT NULL,
	"rule_version_used" text NOT NULL,
	"calculation_trace" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monthly_pays_period_ck" CHECK ("monthly_pays"."period" ~ '^\d{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "monthly_pays_days_ck" CHECK ("monthly_pays"."lop_days" >= 0 AND "monthly_pays"."total_days_in_month" BETWEEN 28 AND 31 AND "monthly_pays"."lop_days" <= "monthly_pays"."total_days_in_month"),
	CONSTRAINT "monthly_pays_nonnegative_amounts_ck" CHECK ("monthly_pays"."gross_pay" >= 0 AND "monthly_pays"."pt_liable_pay" >= 0 AND "monthly_pays"."computed_pt" >= 0)
);
--> statement-breakpoint
ALTER TABLE "employee_history" ADD CONSTRAINT "employee_history_employee_id_employee_records_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monthly_pays" ADD CONSTRAINT "monthly_pays_employee_id_employee_records_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee_records"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "employee_history_employee_time_idx" ON "employee_history" USING btree ("employee_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_records_unit_emp_code_uq" ON "employee_records" USING btree ("unit_id","emp_code");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_records_active_pan_per_unit_uq" ON "employee_records" USING btree ("unit_id","pan_fingerprint") WHERE "employee_records"."status" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "employee_records_unit_status_idx" ON "employee_records" USING btree ("unit_id","status");--> statement-breakpoint
CREATE INDEX "employee_records_pan_fingerprint_idx" ON "employee_records" USING btree ("pan_fingerprint");--> statement-breakpoint
CREATE UNIQUE INDEX "monthly_pays_unit_period_employee_uq" ON "monthly_pays" USING btree ("unit_id","period","employee_id");--> statement-breakpoint
CREATE INDEX "monthly_pays_unit_period_idx" ON "monthly_pays" USING btree ("unit_id","period");