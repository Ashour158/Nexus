-- ============================================================================
-- Child tables inherit their tenant from their parent
-- ============================================================================
--
-- WHY. 20261210120000_tenant_isolation_rls.sql makes a policy for every table that
-- has a "tenantId" column. A child table without one gets nothing: row level security
-- is never enabled on it, so the policy machinery never runs, so the application role
-- - which is NOT the table owner and holds SELECT/INSERT/UPDATE/DELETE on every table -
-- sees every row of it in every tenant. Measured on territory-service as nexus_app with
-- tenant-a bound, before this migration:
--
--   SELECT ... FROM "TerritoryRule" WHERE "territoryId" = <a tenant-b territory>
--     -> returns tenant B's rule, and UPDATE and DELETE on it succeed.
--
-- Same shape, same cause: chatbot ConversationMessage, comm SequenceStep, knowledge
-- KbView, activities EmailMessage, deals DealContact / DealRoomDocument /
-- MutualActionItem, quotes DealRoomDocument / MutualActionItem, workflow WorkflowStep /
-- WorkflowForkTracker. crm, approval, auth, cadence, document, planning and metadata
-- already have their own child-table migrations of this form; this file is the same
-- mechanism applied to the services that never got one.
--
-- HOW, and why not a tenantId column on the child: a child row belongs to a parent, and
-- copying the tenant down invites drift the moment a parent moves or a backfill
-- half-completes. The policy derives the tenant through the parent instead: the child
-- row is visible when a parent row with the same id is visible, and the parent's own
-- policy is what decides that. This grants nothing the parent policy did not already
-- grant.
--
-- FOR ALL, not just SELECT: enabling RLS with a SELECT-only policy would deny every
-- INSERT, UPDATE and DELETE to the application role, and creating a message or a step
-- would start failing. WITH CHECK carries the same condition, so a row cannot be
-- written into another tenant's parent either.
--
-- FAIL CLOSED: with no tenant bound the parent policy admits nothing, the EXISTS is
-- false, and the child admits nothing. There is no setting to forget here.
--
-- A table in the list that this database does not have is skipped with a notice - the
-- same file runs against every service database. A child that exists while its parent
-- does not is an error, because that is a datamodel that disagrees with this list.
--
-- Idempotent: safe to re-run, which it is on every deploy.
-- ============================================================================

DO $$
DECLARE
  spec record;
  child_exists boolean;
  parent_exists boolean;
  created int := 0;
  skipped int := 0;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('TerritoryRule',     'territoryId',    'Territory'),
      ('ConversationMessage','conversationId','Conversation'),
      ('SequenceStep',      'sequenceId',     'EmailSequence'),
      ('KbView',            'articleId',      'KbArticle'),
      ('EmailMessage',      'threadId',       'EmailThread'),
      ('DealContact',       'dealId',         'Deal'),
      ('DealRoomDocument',  'dealRoomId',     'DealRoom'),
      ('MutualActionItem',  'dealRoomId',     'DealRoom'),
      ('WorkflowStep',      'executionId',    'WorkflowExecution'),
      ('WorkflowForkTracker','executionId',   'WorkflowExecution')
    ) AS t(child, fk, parent)
  LOOP
    child_exists := to_regclass(format('public.%I', spec.child)) IS NOT NULL;
    parent_exists := to_regclass(format('public.%I', spec.parent)) IS NOT NULL;

    IF NOT child_exists THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;

    IF NOT parent_exists THEN
      RAISE EXCEPTION
        'child table % exists but its parent % does not; the datamodel and this migration disagree',
        spec.child, spec.parent;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = to_regclass(format('public.%I', spec.parent))
         AND attname = 'tenantId' AND attnum > 0 AND NOT attisdropped
    ) THEN
      RAISE EXCEPTION 'parent table % has no "tenantId" column; it cannot scope its child', spec.parent;
    END IF;

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', spec.child);
    EXECUTE format('DROP POLICY IF EXISTS tenant_inherited ON public.%I', spec.child);
    EXECUTE format(
      'CREATE POLICY tenant_inherited ON public.%I FOR ALL '
      'USING (EXISTS (SELECT 1 FROM public.%I p WHERE p.id = public.%I.%I AND p."tenantId" = nexus_current_tenant())) '
      'WITH CHECK (EXISTS (SELECT 1 FROM public.%I p WHERE p.id = public.%I.%I AND p."tenantId" = nexus_current_tenant()))',
      spec.child, spec.parent, spec.child, spec.fk, spec.parent, spec.child, spec.fk
    );
    created := created + 1;
  END LOOP;

  IF created = 0 THEN
    RAISE NOTICE 'child-table policies: none created in this database (no listed child table present); % skipped', skipped;
  ELSE
    RAISE NOTICE 'child-table policies: % created, % not present in this database', created, skipped;
  END IF;
END $$;

-- Assert the end state on the tables this database does have: every listed child that
-- exists has row level security on and exactly one tenant_inherited policy.
DO $$
DECLARE
  spec record;
  missing text[] := '{}';
  no_rls boolean;
  policy_count int;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('TerritoryRule'), ('ConversationMessage'), ('SequenceStep'), ('KbView'), ('EmailMessage'),
      ('DealContact'), ('DealRoomDocument'), ('MutualActionItem'), ('WorkflowStep'), ('WorkflowForkTracker')
    ) AS t(child)
  LOOP
    CONTINUE WHEN to_regclass(format('public.%I', spec.child)) IS NULL;
    SELECT relrowsecurity INTO no_rls FROM pg_class
     WHERE relname = spec.child AND relnamespace = 'public'::regnamespace;
    SELECT count(*) INTO policy_count FROM pg_policies
     WHERE schemaname = 'public' AND tablename = spec.child AND policyname = 'tenant_inherited';
    IF NOT no_rls OR policy_count <> 1 THEN
      missing := missing || spec.child;
    END IF;
  END LOOP;
  IF array_length(missing, 1) > 0 THEN
    RAISE EXCEPTION 'child-table policies did not take on: %', array_to_string(missing, ', ');
  END IF;
END $$;
