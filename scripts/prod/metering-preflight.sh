#!/usr/bin/env bash
# Sourced by deploy.sh after migrations. Use the same administrative connection
# as migrate.sh. No customer names or raw resource identifiers cross databases.
metering_preflight() (
  set -euo pipefail
  local inventory
  inventory="$(nexus_compose exec -T postgres psql -X -qAt -v ON_ERROR_STOP=1 -U nexus -d nexus_metadata <<'SQL'
COPY (
  SELECT encode(convert_to("tenantId", 'UTF8'), 'hex'), 'custom_modules', encode(sha256(convert_to("apiName", 'UTF8')), 'hex')
  FROM "CustomModule" WHERE "isActive"
  UNION ALL
  SELECT encode(convert_to("tenantId", 'UTF8'), 'hex'), 'sandboxes', encode(sha256(convert_to("name", 'UTF8')), 'hex')
  FROM "Environment" WHERE kind = 'non_production'
) TO STDOUT;
SQL
  )" || return 1
  {
    cat <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '10s';
CREATE TEMP TABLE inventory (encoded text, metric text, digest text) ON COMMIT DROP;
COPY inventory FROM STDIN;
SQL
    if [[ -n "$inventory" ]]; then printf '%s\n' "$inventory"; fi
    cat <<'SQL'
\.
CREATE TEMP TABLE slots ON COMMIT DROP AS
  SELECT convert_from(decode(encoded, 'hex'), 'UTF8') AS tenant, metric, digest FROM inventory;
CREATE TEMP TABLE plans ON COMMIT DROP AS
  SELECT t.id AS tenant, metric, e.enabled, e.plan,
    e.limits -> metric AS policy
  FROM "Tenant" t
  CROSS JOIN unnest(ARRAY['custom_modules','sandboxes','workflow_runs','whatsapp_conversations','e_invoices','ai_agent_runs']) AS m(metric)
  LEFT JOIN "TenantEntitlement" e ON e."tenantId" = t.id
  WHERE t."isActive";
DO $$
DECLARE invalid record;
BEGIN
  FOR invalid IN SELECT * FROM plans WHERE enabled IS DISTINCT FROM true OR
    NOT coalesce(length(btrim(plan)) BETWEEN 1 AND 128, false) OR
    NOT coalesce(jsonb_typeof(policy -> 'limit') = 'number' AND (policy ->> 'limit') ~ '^[0-9]{1,10}$'
      AND policy ->> 'mode' IN ('hard','soft'), false)
  LOOP
    RAISE WARNING 'Provision tenant %, metric % before rollout', invalid.tenant, invalid.metric;
  END LOOP;
  IF FOUND THEN RAISE EXCEPTION 'Missing or invalid usage policies'; END IF;
  IF EXISTS (SELECT 1 FROM plans WHERE (policy ->> 'limit')::bigint > 2000000000)
    THEN RAISE EXCEPTION 'Usage policy exceeds supported range'; END IF;
END $$;
-- Counter-before-claim matches auth-service locking order. Refuse to delete a
-- claim that might represent an in-flight create or an inventory discrepancy.
LOCK TABLE "UsageCounter", "UsageClaim" IN SHARE ROW EXCLUSIVE MODE;
DO $$
DECLARE stale record;
BEGIN
  SELECT p.tenant, p.metric INTO stale FROM plans p
    JOIN "UsageClaim" c ON c."tenantId" = p.tenant AND c.metric = p.metric
    LEFT JOIN slots s ON s.tenant = p.tenant AND s.metric = p.metric AND s.digest = c."keyHash"
    WHERE p.metric IN ('custom_modules','sandboxes') AND (s.digest IS NULL OR c.period <> 'active') LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'Reconcile stale % claims for tenant %', stale.metric, stale.tenant; END IF;
END $$;
INSERT INTO "UsageClaim" (id, "tenantId", metric, "keyHash", period)
  SELECT gen_random_uuid()::text, s.tenant, s.metric, s.digest, 'active'
  FROM slots s JOIN plans p USING (tenant, metric)
  ON CONFLICT ("tenantId",metric,"keyHash") DO NOTHING;
INSERT INTO "UsageCounter" (id, "tenantId", metric, period, used, "updatedAt")
  SELECT gen_random_uuid()::text, p.tenant, p.metric, 'active', count(s.digest), now()
  FROM plans p LEFT JOIN slots s USING (tenant, metric)
  WHERE p.metric IN ('custom_modules','sandboxes') GROUP BY p.tenant, p.metric
  ON CONFLICT ("tenantId",metric,period) DO UPDATE SET used = excluded.used, "updatedAt" = now()
  WHERE "UsageCounter".used <> excluded.used;
DO $$
DECLARE overage record;
BEGIN
  FOR overage IN SELECT p.tenant, p.metric, p.policy ->> 'mode' AS mode FROM plans p
    JOIN "UsageCounter" c ON c."tenantId" = p.tenant AND c.metric = p.metric
    WHERE c.period IN ('active', to_char(now() AT TIME ZONE 'UTC','YYYY-MM'))
      AND c.used > (p.policy ->> 'limit')::bigint
  LOOP
    IF overage.mode = 'hard' THEN
      RAISE EXCEPTION 'Tenant % exceeds hard limit for %', overage.tenant, overage.metric;
    END IF;
    RAISE WARNING 'Tenant % exceeds soft limit for %', overage.tenant, overage.metric;
  END LOOP;
END $$;
COMMIT;
SQL
  } | nexus_compose exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U nexus -d nexus_auth
)
