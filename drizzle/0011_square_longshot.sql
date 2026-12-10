ALTER TABLE "workflow_records" ADD CONSTRAINT "workflow_records_payload_consistency_ck" CHECK (jsonb_typeof("workflow_records"."payload") = 'object'
        AND "workflow_records"."record_id" <> ''
        AND "workflow_records"."payload"->>'id' = "workflow_records"."record_id"
        AND COALESCE("workflow_records"."payload"->>'unitId', '') = COALESCE("workflow_records"."unit_id", '')
        AND COALESCE("workflow_records"."payload"->>'jurisdictionId', '') = COALESCE("workflow_records"."jurisdiction_id", '')
        AND COALESCE("workflow_records"."payload"->>'status', '') = COALESCE("workflow_records"."status", ''));