-- ============================================================================
-- Append-only audit log, enforced by the database
-- ============================================================================
--
-- An audit trail that the application can rewrite is not evidence. This makes
-- the database itself refuse:
--   * DELETE of any audit row, and
--   * any UPDATE that changes a stored value.
--
-- The one permitted UPDATE is NULLing a column, which is what GDPR erasure
-- needs: `AuditLog.userId` is declared `onDelete: SetNull`, so deleting a user
-- nulls the reference in their audit rows. Erasure therefore still works, but
-- the record of the action itself can never be altered or removed.
--
-- Idempotent: safe to re-run. Applies to every table named "AuditLog" in the
-- current schema (auth-service and audit-consumer each have one).
-- ============================================================================

CREATE OR REPLACE FUNCTION nexus_audit_row_is_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  old_row jsonb;
  new_row jsonb;
  column_name text;
  old_value jsonb;
  new_value jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'audit log rows are append-only: DELETE is not permitted on %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING HINT = 'Audit retention and GDPR erasure null out PII; they never delete the record of an action.';
  END IF;

  old_row := to_jsonb(OLD);
  new_row := to_jsonb(NEW);

  FOR column_name IN SELECT jsonb_object_keys(old_row) LOOP
    old_value := old_row -> column_name;
    new_value := new_row -> column_name;
    -- `to_jsonb(NEW) -> column` yields jsonb 'null' for a SQL NULL, which is
    -- NOT SQL NULL, so the emptiness test has to look at the jsonb type.
    IF old_value IS DISTINCT FROM new_value
       AND coalesce(jsonb_typeof(new_value), 'null') <> 'null' THEN
      RAISE EXCEPTION 'audit log rows are append-only: column % on %.% cannot be changed',
        column_name, TG_TABLE_SCHEMA, TG_TABLE_NAME;
    END IF;
  END LOOP;

  RETURN NEW;
END $$;

DO $$
DECLARE
  target record;
  covered int := 0;
BEGIN
  FOR target IN
    SELECT c.oid::regclass AS relation
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r'
      AND n.nspname = current_schema()
      AND c.relname = 'AuditLog'
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS nexus_audit_append_only ON %s', target.relation);
    EXECUTE format(
      'CREATE TRIGGER nexus_audit_append_only BEFORE UPDATE OR DELETE ON %s '
      'FOR EACH ROW EXECUTE FUNCTION nexus_audit_row_is_append_only()',
      target.relation
    );
    -- Defence in depth: even if the trigger is dropped, the grant is gone.
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %s FROM PUBLIC', target.relation);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_app') THEN
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %s FROM nexus_app', target.relation);
    END IF;
    covered := covered + 1;
  END LOOP;

  RAISE NOTICE 'audit immutability: % AuditLog table(s) protected', covered;
END $$;
