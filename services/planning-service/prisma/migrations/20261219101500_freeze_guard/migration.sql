-- Share a transaction lock with the final capture. A write that passed the
-- application's preflight before a concurrent freeze must not commit afterward.
CREATE FUNCTION planning_check_period() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  payload jsonb;
  tenant text;
  period_key text;
BEGIN
  payload := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  tenant := payload ->> 'tenantId';
  period_key := coalesce(payload ->> 'period', payload ->> 'periodKey');
  PERFORM pg_advisory_xact_lock(hashtext(tenant), hashtext(period_key));
  IF EXISTS (SELECT 1 FROM "ForecastFreeze" WHERE "tenantId" = tenant AND "period" = period_key) THEN
    RAISE EXCEPTION 'Forecast period frozen' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER quota_open BEFORE INSERT OR UPDATE OR DELETE ON "Quota"
FOR EACH ROW EXECUTE FUNCTION planning_check_period();
CREATE TRIGGER forecast_open BEFORE INSERT OR UPDATE OR DELETE ON "ForecastSubmission"
FOR EACH ROW EXECUTE FUNCTION planning_check_period();
CREATE TRIGGER override_open BEFORE INSERT OR UPDATE OR DELETE ON "ForecastOverride"
FOR EACH ROW EXECUTE FUNCTION planning_check_period();
