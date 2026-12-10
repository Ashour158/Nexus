# Tenant isolation and audit immutability

What is enforced, where, and what is still open before production traffic.

## 1. Where isolation actually happens today

| Layer | Mechanism | Status |
|---|---|---|
| Application queries | `createTenantPrismaExtension` (`packages/service-utils`) injects `tenantId` and **throws** `TenantContextError` when no tenant is in context | Enforced, fail-closed, default on |
| Application context | `createService` seeds the tenant from the **verified JWT** (`request.user.tenantId`), never from `x-tenant-id` | Enforced |
| Database | PostgreSQL row-level security policies on every table with a `tenantId` column | **Installed, not yet forcing** — see §2 |

The database layer is the one that cannot be forgotten by a query, so it is the
one that matters. It is not switched on yet, and §2 says exactly why.

## 2. Database row-level security: what is in place

`infrastructure/postgres/migrations/20261210120000_tenant_isolation_rls.sql`:

* derives the table list from `pg_class` + `information_schema` (every table in
  the current schema with a `tenantId` column), so it cannot drift the way the
  2025 hand-written list did;
* creates a `tenant_isolation` policy with both `USING` and `WITH CHECK`:
  `"tenantId" = current_setting('app.current_tenant_id', true)`;
* fails closed: with no tenant in the session the policy matches no rows and
  rejects inserts, instead of matching everything;
* keeps `current_tenant_id()` working for older policies, now reading the same
  setting the application writes (`app.current_tenant_id` — the 2025 migration
  read `app.current_tenant`, so it could never have matched).

`20261210120200_app_role.sql` creates `nexus_app` (`NOSUPERUSER NOBYPASSRLS`,
owns nothing). Without a non-owner role, RLS never applies: the stock postgres
image makes `POSTGRES_USER` a **superuser**, and superusers bypass every policy.

### Why it is not forcing yet

`FORCE ROW LEVEL SECURITY` is opt-in (`scripts/db/apply-rls.sh --enforce`), and
so is installing the policies at all (`NEXUS_RLS_POSTURE` in
`scripts/prod/deploy.sh`), because one thing is still not in place across most of
the 35 services: **every transaction that touches tenant data must set
   `app.current_tenant_id`.** With PgBouncer in transaction pooling mode a bare
   `SET` can land on a different backend than the query, so the setting has to be
   `SET LOCAL` inside the same transaction. `createTenantScopedClient` in
   `@nexus/service-utils` does that: every query it runs opens a transaction and
   binds the setting first, from the request scope (`runInTenantScope`) or from
   whatever a public path resolved before it touched a tenant row.

   ```ts
   import { createTenantScopedClient, runInTenantScope } from '@nexus/service-utils';

   const scoped = createTenantScopedClient(prisma);

   await runInTenantScope({ tenantId, userId }, () =>
     scoped.deal.findMany()          // only this tenant's rows, by policy
   );
   ```

   Do **not** wrap individual Prisma calls in their own transaction to get this:
   a nested `$transaction` inside a service's existing transaction does not see
   that transaction's uncommitted writes, and it deadlocks under a small pool.

The application already connects as `nexus_app`: every service `DATABASE_URL` in
`docker-compose.yml` is built from `POSTGRES_APP_USER`, and
`scripts/prod/secrets-init.sh` writes `nexus_app`. Nothing needs a
connection-string change, which also means there is no configuration in which the
services quietly run as the owner. What `ENABLE ROW LEVEL SECURITY` does on its
own is bind that non-owner role: install the policies before the tenant session
is wired and every list in the product comes back empty. `FORCE` only extends the
policies to the table owner, and changes nothing for `nexus_app`. That is why
both are separate, deliberate steps rather than part of a default apply.

### Rollout order (all four, in this order)

```bash
# 1. policies + role, no forcing
scripts/db/apply-rls.sh --database "$CRM_DATABASE_URL"

# 2. put the generated nexus_app password in the secret store (the service
#    DATABASE_URLs already name nexus_app; the password is the missing half),
#    and set the tenant session in every transaction that touches tenant data
#    (createTenantScopedClient / runInTenantScope)

# 3. prove the policies behave, against a real server
scripts/db/verify-rls.sh --admin-url "$PG_ADMIN_URL"

# 4. force it, per database, once that service is wired
scripts/db/apply-rls.sh --enforce --database "$CRM_DATABASE_URL"
```

`apply-rls.sh` verifies its own work from the catalog and exits non-zero if the
result is not what it claims (policy count, forced count, role privileges).

Both steps decide the posture per database: `--database URL=policies` for a
one-off run, or a posture file (`<posture> <database name>` per line) that the
deploy reads. `scripts/db/posture.sh` is the single place that resolves it, and
`scripts/prod/verify-rls-posture.sh` reconciles each database against its own
posture, not against one flag for the fleet. Moving one database at a time is
the point: a database can reach `enforced` while its neighbour is still at
`role-only`, and the gate will hold each to what it was told.

### Cross-tenant work

Background sweeps, relayers and retention jobs legitimately span tenants. The
mechanism is a database object, never a setting: a policy keyed on a session
marker is a policy the application can switch off itself.

- A read that must span tenants gets a `SECURITY DEFINER` function with a fixed
  `search_path`, `REVOKE`d from `PUBLIC` and granted to the roles that need it.
- A background worker that must span tenants gets a permissive policy bound to a
  dedicated role it alone connects as: `outbox-relay` reads across tenants as
  `nexus_relay`, which is `NOBYPASSRLS` and owns nothing, and one permissive
  policy per outbox table, granted to that role alone, lets it see every row of
  those tables and nothing else. See the runbook section "The one cross-tenant
  role".

`withCrossTenantSession` and `withTenantSession` are gone from `@nexus/security`,
and so are `app.cross_tenant` and the `nexus_cross_tenant()` policies that read
it: `20261211180000_remove_cross_tenant_escape_hatch` recreates every
`tenant_isolation` policy without the disjunct and drops the function, and
`apply-rls.sh` applies it in every posture. Nothing in production called the
helper: the sweeps use `runCrossTenant`, an in-process flag that stops the Prisma
extension adding `where: { tenantId }` and never touches the database. Those
sweeps are named in `cross-tenant-escape-hatch-inventory.md`, and each needs one
of the two mechanisms above before its database is enforced.

## 3. Audit immutability

`20261210120100_audit_log_immutability.sql` adds a trigger to every `AuditLog`
table that:

* rejects `DELETE` outright, and
* rejects any `UPDATE` that changes a stored value.

The single permitted update is nulling a column. That is deliberate: GDPR
erasure deletes a user, and `AuditLog.userId` is `onDelete: SetNull`, so the
erasure path still works while the record of what happened survives. Erasure
nulls the person out of the audit trail; it does not erase the trail.

Grants are revoked as well (`UPDATE`, `DELETE`, `TRUNCATE`), so dropping the
trigger is not enough to rewrite history.

## 4. Route authorization

`packages/service-utils/src/route-authorization.ts` plus one `preHandler` in
`createService` authorizes every route whose path names a permission namespace,
whether or not the handler remembered a `requirePermission(...)`. See the header
of that file for the rules. Two things to know as an operator:

* `NEXUS_ROUTE_AUTHZ=off` disables it fleet-wide and logs a warning at boot. It
  is a rollback, not a configuration.
* At boot each service logs the routes it registered whose path names no
  permission namespace. Those are authenticated but not resource-authorized;
  `packages/service-utils/src/__tests__/route-authz-coverage.test.ts` pins that
  list so a new namespace cannot appear silently.

## 5. What is still open

| Gap | Consequence | Owner |
|---|---|---|
| RLS not forced (see §2) | Isolation rests on application code: a query that bypasses the Prisma extension (raw SQL, a new service, a script) can read across tenants | Deploy + service owners |
| Per-request tenant session not wired in crm-service and friends | Cannot force RLS for them yet | Service owners |
| `auth-service` session hardening (refresh tokens stored in plaintext, no revocation on password change, deactivated users can keep refreshing) | A database dump yields live refresh tokens; a stolen session survives a password change | auth-service owner |
| Next.js 14 and Fastify 4 high advisories still open | See `docs/SECURITY-EXCEPTIONS.md`; both exit plans say "before commercial launch" | Platform |
