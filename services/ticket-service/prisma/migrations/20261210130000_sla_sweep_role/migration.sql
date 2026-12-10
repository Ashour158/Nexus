-- The SLA breach sweep crosses tenants by design: it has to find every tenant's
-- due tickets before it can bind one. It cannot do that as the application role,
-- because the application role's policies match only a tenant that is already
-- bound, and a sweep has no tenant until it has read a row.
--
-- The alternative was a SECURITY DEFINER function. This is a role instead, for one
-- reason: the repository already answers "background work that spans tenants" with a
-- role (nexus_relay, 20261210120300), and a second mechanism would be a second thing
-- to keep correct. A function is a second projection of the table, rewritten every
-- time a column moves.
--
-- WHAT THIS ROLE IS NOT
--   It is not the application role. It cannot be reached with the application's
--   credentials, and that part is enforced here: no grant is made to the app role,
--   and the policies name only nexus_sla_sweep.
--
-- WHAT IS NOT BUILT YET, AND THIS MIGRATION DOES NOT CLAIM
--   Credential separation. The role exists and the grants are right, but nothing yet
--   stops the application from being handed its password. The precedent is not a
--   separation either: nexus_relay's password is handed to the services in
--   docker-compose.yml (AUTH_DATABASE_URL, CRM_DATABASE_URL and the rest are all
--   nexus_relay), and scripts/prod/deploy.sh says so in a comment - "the role password
--   comes from the same secret the services use". So the mechanism for keeping a
--   cross-tenant role out of the application's environment does not exist yet, for
--   this role or for the relay.
--
--   Until it does, the honest posture line is: the grant is proven, and the
--   separation of credentials is outstanding. Outstanding work, named: the sweep runs
--   as its own process, reads its URL from a secret only that process mounts, and the
--   application's manifest does not carry it. Nothing in this file pretends otherwise.
--
-- WHAT IT CAN SEE
--   Every row of "Ticket", and nothing else except the two tables it writes as part
--   of flagging a breach. The grant is named table by table on purpose: a sweep role
--   with the schema would be a second application.
--
-- THIS IS NOT READ-ONLY, AND THE POSTURE REPORT MUST SAY SO
--   The sweep's job is to flag a breach and escalate it, so it writes: the flag on
--   "Ticket", the event row, and the outbox row that carries the notification. A
--   read-only grant would leave the sweep able to see every tenant's tickets and
--   unable to do anything about them, which is the defect this migration exists to
--   fix. The writes are limited to those three tables and to those operations.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_sla_sweep') THEN
    CREATE ROLE nexus_sla_sweep LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
    RAISE NOTICE 'created role nexus_sla_sweep (owns nothing; cross-tenant read is the policies below)';
  ELSE
    ALTER ROLE nexus_sla_sweep NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    RAISE NOTICE 'role nexus_sla_sweep already exists; attributes re-asserted';
  END IF;
END
$$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO nexus_sla_sweep', current_database());
END
$$;
GRANT USAGE ON SCHEMA public TO nexus_sla_sweep;

DROP POLICY IF EXISTS sla_sweep_scan ON "Ticket";
CREATE POLICY sla_sweep_scan ON "Ticket"
  FOR SELECT TO nexus_sla_sweep USING (true);

DROP POLICY IF EXISTS sla_sweep_claim ON "Ticket";
CREATE POLICY sla_sweep_claim ON "Ticket"
  FOR UPDATE TO nexus_sla_sweep USING (true) WITH CHECK (true);

-- Column-level, not table-level. This role can reach every row in the database, so
-- the column list is the last boundary left: a bug in the sweep can then mis-set a
-- breach flag, and cannot rewrite a subject, a tenantId or a status across every
-- tenant at once.
GRANT SELECT ON TABLE public."Ticket" TO nexus_sla_sweep;
GRANT UPDATE ("slaBreached", "firstResponseBreached", "resolutionBreached")
  ON TABLE public."Ticket" TO nexus_sla_sweep;
GRANT INSERT ON TABLE public."TicketEvent" TO nexus_sla_sweep;
GRANT INSERT ON TABLE public."OutboxMessage" TO nexus_sla_sweep;

-- Append-only, and the policy carries the value boundary a grant cannot express: this
-- role may insert a breach event and no other kind. If the sweep ever needs a second
-- event type, this line is where that is admitted, on purpose.
DROP POLICY IF EXISTS sla_sweep_event_insert ON "TicketEvent";
CREATE POLICY sla_sweep_event_insert ON "TicketEvent"
  FOR INSERT TO nexus_sla_sweep WITH CHECK ("type" = 'sla_breached');

-- Same reasoning: the sweep may hand the relay the two messages it produces, and no
-- other topic. A grant cannot say this; the policy can.
DROP POLICY IF EXISTS sla_sweep_outbox_insert ON "OutboxMessage";
CREATE POLICY sla_sweep_outbox_insert ON "OutboxMessage"
  FOR INSERT TO nexus_sla_sweep
  WITH CHECK ("topic" IN ('ticket.sla.breached', 'notification.requested'));
