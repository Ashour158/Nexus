-- Read-only rollout guard. Run against Finance after migrations and after any
-- schema-only db push, which omits trigger installation.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgrelid = '"Quote"'::regclass AND t.tgname = 'reporting_quote_delta'
      AND t.tgenabled IN ('O', 'A') AND t.tgtype = 21
      AND t.tgfoid = to_regprocedure('reporting_quote_change()')
      AND pg_get_functiondef(t.tgfoid) LIKE '%reporting.quote_snapshot%'
      AND pg_get_functiondef(t.tgfoid) LIKE '%nexus.analytics.events%'
  ) THEN
    RAISE EXCEPTION 'Finance quote reporting trigger unavailable. Apply migration 20270107110000_quote_reporting_snapshot.';
  END IF;
END $$;
