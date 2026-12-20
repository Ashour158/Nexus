-- Keep CRM, outbox snapshots and stage-weighted reports on the same probability.
-- Run as the caller under the existing tenant policies. FOR SHARE serializes new
-- deals, moves and restores with concurrent edits to their destination stage.
CREATE FUNCTION crm_deal_stage_probability() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE stage_probability integer;
BEGIN
  IF NEW.status IN ('OPEN', 'DORMANT') AND NEW."deletedAt" IS NULL THEN
    IF TG_OP = 'INSERT' OR OLD."stageId" IS DISTINCT FROM NEW."stageId"
       OR OLD."deletedAt" IS NOT NULL OR OLD.status NOT IN ('OPEN', 'DORMANT') THEN
      SELECT s.probability INTO stage_probability
        FROM "Stage" s
        WHERE s.id = NEW."stageId" AND s."tenantId" = NEW."tenantId"
        FOR SHARE;
    ELSE
      -- The existing deal row serializes writes with the stage fan-out. Heal
      -- stale pre-migration probabilities without taking an extra row lock.
      SELECT s.probability INTO stage_probability
        FROM "Stage" s WHERE s.id = NEW."stageId" AND s."tenantId" = NEW."tenantId";
    END IF;
    IF FOUND THEN
      NEW.probability := LEAST(100, GREATEST(0, stage_probability));
    END IF;
    -- Never interpret an invalid open/closed pair as won or add it to pipeline.
    IF NEW."forecastCategory" = 'CLOSED' THEN
      NEW."forecastCategory" := 'OMITTED';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER crm_deal_stage_probability
BEFORE INSERT OR UPDATE ON "Deal"
FOR EACH ROW EXECUTE FUNCTION crm_deal_stage_probability();

-- A probability-only edit has no subsequent deal edit to relay. Publish a full
-- snapshot per affected deal in the SAME transaction, using the resulting
-- business version. Preserve manual category choices and terminal outcomes.
CREATE FUNCTION crm_stage_forecast_delta() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  WITH changed AS (
    UPDATE "Deal" d
      SET probability = NEW.probability, version = d.version + 1,
          "updatedAt" = now() AT TIME ZONE 'UTC'
      WHERE d."stageId" = NEW.id AND d."tenantId" = NEW."tenantId"
        AND d."deletedAt" IS NULL AND d.status IN ('OPEN', 'DORMANT')
      RETURNING d.id, d."tenantId", d.version, d.name, d."ownerId", d."accountId",
                d."pipelineId", d."stageId", d.status, d.amount, d.currency,
                d."expectedCloseDate", d.probability, d."forecastCategory"
  )
  INSERT INTO "OutboxMessage" (
    id, topic, "tenantId", "aggregateId", "eventType", headers, payload, status, "createdAt", "updatedAt"
  )
  SELECT gen_random_uuid()::text, 'nexus.crm.deals', "tenantId", id, 'deal.updated',
    jsonb_build_object('eventType', 'deal.updated', 'tenantId', "tenantId", 'source', 'crm-service'),
    jsonb_build_object('id', id, 'dealId', id, 'dealVersion', version, 'name', name,
      'ownerId', "ownerId", 'accountId', "accountId", 'pipelineId', "pipelineId",
      'stageId', "stageId", 'status', status, 'amount', amount, 'currency', currency,
      'expectedCloseDate', to_char("expectedCloseDate", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'probability', probability, 'forecastCategory', "forecastCategory",
      'changedFields', jsonb_build_array('probability')),
    'PENDING', now(), now()
  FROM changed;
  RETURN NEW;
END;
$$;

CREATE TRIGGER crm_stage_forecast_delta
AFTER UPDATE OF probability ON "Stage"
FOR EACH ROW WHEN (OLD.probability IS DISTINCT FROM NEW.probability)
EXECUTE FUNCTION crm_stage_forecast_delta();
