-- Operator-only Auth database task. See workspace-access.md for the procedure.
-- Keep RLS enabled. A workspace admin cannot call this through the settings API.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog, public, pg_temp;
CREATE TEMP TABLE workspace_change ON COMMIT DROP AS
  SELECT :'workspace_id'::text AS id, :'workspace_slug'::text AS slug,
         :'operation'::text AS operation, :'change_ref'::text AS ref;
DO $body$
DECLARE
  target record;
  workspace record;
  last_change text;
  next_active boolean;
  changed_users integer;
  closed_sessions integer;
BEGIN
  SELECT * INTO STRICT target FROM pg_temp.workspace_change;
  IF target.operation NOT IN ('suspend', 'restore', 'archive')
      OR target.ref !~ '^[a-zA-Z0-9][a-zA-Z0-9._/-]{2,95}$'
      OR target.id = '' OR target.slug = '' THEN
    RAISE EXCEPTION 'Invalid workspace operation or change reference';
  END IF;
  PERFORM set_config('app.tenant_id',target.id,true);
  -- An underprivileged connection could silently omit sessions or invitations.
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['"User"','"Tenant"','"Session"','"Invitation"',
        '"ApiKey"','"AuditLog"','"PasswordReset"']) AS rel WHERE row_security_active(rel::regclass)) THEN
    RAISE EXCEPTION 'Use the maintenance identity with complete visibility on the Auth tables';
  END IF;
  SELECT id, "isActive", settings->>'workspaceKind' AS kind INTO STRICT workspace
    FROM public."Tenant" WHERE id=target.id AND slug=target.slug FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public."AuditLog" WHERE "tenantId"=workspace.id AND resource='WorkspaceAccess'
     AND "newValue"->>'changeRef'=target.ref) THEN
    RAISE EXCEPTION 'Change reference was already used for this workspace';
  END IF;
  SELECT action INTO last_change FROM public."AuditLog"
    WHERE "tenantId"=workspace.id AND resource='WorkspaceAccess' AND "resourceId"=workspace.id
    ORDER BY "createdAt" DESC, id DESC LIMIT 1;
  IF target.operation='suspend' THEN
    IF NOT workspace."isActive" THEN RAISE EXCEPTION 'Workspace is already inactive'; END IF;
  ELSIF workspace."isActive" OR last_change IS DISTINCT FROM 'SUSPEND' THEN
    RAISE EXCEPTION 'Only a workspace suspended by this procedure may be restored or archived';
  END IF;
  IF target.operation='archive' AND workspace.kind IS DISTINCT FROM 'business_line' THEN
    RAISE EXCEPTION 'Archiving is limited to separate business lines';
  END IF;
  next_active := target.operation='restore';
  UPDATE public."Tenant" SET "isActive"=next_active, "updatedAt"=clock_timestamp() WHERE id=workspace.id;
  UPDATE public."User" SET "accessVersion"="accessVersion"+1,"updatedAt"=clock_timestamp()
    WHERE "tenantId"=workspace.id;
  GET DIAGNOSTICS changed_users = ROW_COUNT;
  DELETE FROM public."Session" AS s USING public."User" AS u
    WHERE s."userId"=u.id AND u."tenantId"=workspace.id;
  GET DIAGNOSTICS closed_sessions = ROW_COUNT;
  UPDATE public."PasswordReset" AS r SET "usedAt"=now() FROM public."User" AS u
    WHERE r."userId"=u.id AND u."tenantId"=workspace.id AND r."usedAt" IS NULL;
  UPDATE public."ApiKey" SET "expiresAt"=now() WHERE "tenantId"=workspace.id
    AND ("expiresAt" IS NULL OR "expiresAt">now());
  UPDATE public."Invitation" SET "revokedAt"=now(),"pendingEmail"=NULL
    WHERE "tenantId"=workspace.id AND "acceptedAt" IS NULL AND "revokedAt" IS NULL;
  INSERT INTO public."AuditLog" (id,"tenantId",action,resource,"resourceId","oldValue","newValue","createdAt")
  VALUES (gen_random_uuid()::text,workspace.id,upper(target.operation),'WorkspaceAccess',workspace.id,
    jsonb_build_object('active',workspace."isActive"),
    jsonb_build_object('active',next_active,'operator',session_user,'changeRef',target.ref,
      'members',changed_users,'closedSessions',closed_sessions),clock_timestamp());
END
$body$;
COMMIT;
