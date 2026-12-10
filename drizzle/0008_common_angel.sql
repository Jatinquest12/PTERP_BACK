ALTER TABLE "unit_ledger_entries" ADD CONSTRAINT "unit_ledger_entries_amount_ck" CHECK ("unit_ledger_entries"."amount" <> 0 AND
        (("unit_ledger_entries"."entry_type" IN ('OPENING_BALANCE', 'CREDIT', 'DEBIT') AND "unit_ledger_entries"."amount" > 0)
          OR "unit_ledger_entries"."entry_type" = 'ADJUSTMENT'));