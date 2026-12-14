# Production deploy runbook

One command deploys Nexus to the production host. This runbook says what has to
exist on the host first, what the command does, how to rehearse it, and what to
do when it fails.

The target is not fixed. `scripts/prod/target.sh` is the one place that decides
what the stack looks like (`vps` by default, `managed` for a platform that
provides the data services), and everything here follows from it. To provision a
fresh host from nothing, read [PROVISION.md](./PROVISION.md) instead: it is the
one-pager. This document is the reference for what the deploy does and how to
operate it afterwards.

For total host loss, see [DISASTER_RECOVERY.md](./DISASTER_RECOVERY.md).

---

## 1. What the host must have before the first run

Nothing here is in the repository, and nothing here can be created by the deploy
script itself. This is the real go-live checklist.

| # | Requirement | Why | Check |
|---|---|---|---|
| 1 | Docker Engine + Compose v2.20 or newer | `up --wait` and `ps --format json` need it | `docker compose version` |
| 2 | A git clone of this repo anywhere (`$NEXUS_DIR`) | scripts resolve the repo from their own location | `ls $NEXUS_DIR/docker-compose.yml` |
| 3 | `/etc/nexus/prod.env`, mode 0600, outside the repo | every secret the stack needs; a tracked `.env` gets clobbered by `git reset` | `sudo scripts/prod/deploy.sh --dry-run` |
| 4 | 10 GB free on the Docker data root | image pulls plus the pre-deploy snapshot | `df -h /var/lib/docker` |
| 5 | The release images in the registry, **or** a decision to build on the host | the deploy refuses to start a release it cannot fully pull | `--images registry` / `--images build` |
| 6 | DNS for `DOMAIN` pointing at this host | the health gate proves the public edge answers | `dig +short $DOMAIN` |
| 7 | Ports 80 and 443 free (vps target only) | caddy binds them | `ss -ltnp \| grep -E ':(80\|443)'` |
| 7b | `NEXUS_SMOKE_PASSWORD` in `/etc/nexus/prod.env`, mode 0600, root-owned | the tenant smoke test signs in to its two fixture workspaces on every run after the first. A missing one stops the deploy before it calls anything: a hard stop on purpose, because a smoke test that quietly skips is worse than none | `sudo grep -c '^NEXUS_SMOKE_PASSWORD=' /etc/nexus/prod.env` |

Optional but required for the full production story:

| # | Requirement | Why |
|---|---|---|
| 8 | `age` + `sops` on the host, and the age private key at `/root/.config/sops/age/nexus-prod-keys.txt` | only needed to *decrypt* `/etc/nexus/prod.env` from the committed SOPS bundle, or to re-encrypt it for recovery |
| 8b | `NEXUS_TARGET_KIND` and, for `managed`, `deploy/target-managed.yml` | says whether this host runs the data services or points at a platform | `sudo scripts/prod/deploy.sh --dry-run` prints the target |
| 9 | An alert webhook (`ALERT_WEBHOOK_URL`) | without it Alertmanager starts but delivers nowhere |
| 10 | `rclone` remote + `age` recipient for backups | the nightly backup uploads off-host and refuses to run without them |
| 11 | A restore drill report | a backup nobody restored is unproven |

### 1a. Fastest path to a deployable host (no SOPS yet)

```sh
cd $NEXUS_DIR
sudo scripts/prod/secrets-init.sh --domain crm.example.com --public-ip $NEXUS_HOST
```

It generates strong random values with `openssl`, writes `/etc/nexus/prod.env`
mode 0600 outside the repository, and prints the path and key names. It never
prints a secret value. If `DOMAIN` is the only thing you know, pass only that.

Keep a recovery copy so a replacement host can be rebuilt (optional, recommended):

```sh
cd $NEXUS_DIR
cp /etc/nexus/prod.env ./secrets/prod.env
scripts/sops-encrypt.sh secrets/prod.env secrets/prod.env.sops.env   # needs an age recipient in .sops.yaml
rm -f ./secrets/prod.env
git add .sops.yaml secrets/prod.env.sops.env && git commit -m "chore(secrets): encrypted prod bundle"
```

### 1b. Host with a SOPS bundle

```sh
sudo install -d -m 700 /root/.config/sops/age /etc/nexus
sudo install -m 600 nexus-prod-keys.txt /root/.config/sops/age/nexus-prod-keys.txt
cd $NEXUS_DIR
sudo SOPS_AGE_KEY_FILE=/root/.config/sops/age/nexus-prod-keys.txt \
  scripts/sops-decrypt.sh secrets/prod.env.sops.env /etc/nexus/prod.env
```

`sops-decrypt.sh` refuses to write inside the repository, rejects placeholder
values, and writes atomically at mode 0600.

---

## 2. Rehearse before you deploy

```sh
cd $NEXUS_DIR
sudo scripts/prod/deploy.sh --dry-run
```

Every check in the dry run is read-only. It reads git, the registry, the running
containers and the database, and changes nothing on the host. It reports each
check as `ok`, `warn`, `FAIL` or `skip`, then a summary. `FAIL` means a real run
would refuse to start, so the first real run is never the first time you learn
what is missing.

What it verifies:

- docker present, daemon reachable, compose version new enough
- free disk and inodes on the Docker data root
- not inside a broken clone; no tracked `.env`; no tracked plaintext secrets
- runtime dotenv exists, is outside the repo, is mode 0600, has no CRLF or
  duplicate keys, and has real (non-placeholder) values for the critical secrets
- `docker compose config` renders, and no critical variable is unset
- every image for the target tag exists in the registry (or every Dockerfile
  exists in build mode)
- every database the compose file connects to exists on the server
- the last known-good release is recorded, and how many services are running
- age of the newest backup artifact
- something is listening on 80/443

---

## 3. Deploy

```sh
cd $NEXUS_DIR
sudo scripts/prod/deploy.sh
```

It prints the plan and asks you to type `deploy`. For automation, add `--yes`.

What it does, in order, stopping at the first failure:

1. **preflight** (as above). A failure here changes nothing.
2. **lock**. Refuses to run while another deploy or rollback holds the lock.
3. **snapshot**. `pg_dump` every database to
   `/var/backups/nexus/snapshots/pg-pre-deploy-<utc>/`, then restores each dump
   into a scratch database and records the per-table row counts. A dump that
   cannot be restored fails the deploy before anything is migrated.
4. **migrate**. `prisma migrate deploy` per service, inside the service's own
   image, with the repository's migrations bind-mounted read-only. No Node or
   pnpm is needed on the host. Missing databases are created first. A service
   whose database already has tables but no migration history stops the deploy
   with the exact baseline command (Prisma P3005).
5. **alert routing**. Renders the Alertmanager config with real credentials when
   `ALERT_WEBHOOK_URL` is set, so alerts actually deliver.
6. **images**. `docker compose pull` for the whole stack (or `build` with
   `--images build`).
7. **start**. `docker compose up -d --wait --wait-timeout <timeout> --remove-orphans`.
8. **health gate**. Every service running and passing its own container
   healthcheck, then a real request to the public edge that must return 200.
   `blueprint-service` must answer its own `/health` here: every deal stage move
   validates against it, so a release with it down is not usable.
8b. **tenant smoke test**. Proves two separate claims against the deployed edge:
   that the product works in the configuration this deploy ships, and that this
   configuration has no database-level isolation. See below.
9. **record**. Writes the release to `.nexus-last-good` and appends to
   `releases.log`, which is what rollback reads.
10. **evidence**. Writes `/var/log/nexus/deploy-<utc>.json` with the tag, commit,
    image list, timings, snapshot path and outcome.

If step 7, 8 or 8b fails, the deploy rolls back to the last known-good release
by itself, then exits non-zero. If there is no known-good release yet (first ever
deploy), it says so and prints the recovery options instead of pretending.

### What the deployment contains, and what it does not

The stack is the merged compose project, not the `services/` directory. The list
is whatever this prints, and it is the one to trust:

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile prod config --services | sort
```

Fifty services on `cdb06862`. Three directories under `services/` are full of code
and are not among them, deliberately, each with a `DEPRECATED.md` beside it:

| directory | decommissioned in | why, and where the function went |
| --- | --- | --- |
| `services/deals-service` | 15203185, 2026-07-04 | Orphaned duplicate of crm-service. Deal CRUD was already served there, and the quote-projection read-model moved there; removed from compose and from the Kong routes. |
| `services/leads-service` | 8e1f14b6 | Orphaned duplicate of crm-service. The web BFF proxies `/api/leads` to `crm-service:3001` and never to this service. |
| `services/quotes-service` | 8e1f14b6 | Merged into finance-service: the DealRoom models and the deal-room routes moved there. It is the second half of the dual-Quote problem the merge removed. |

Being in `services/` is not the same as being deployed. CI builds no image for
any of the three (the image matrix has no entry for them), so a fix that merges
into one of those directories changes nothing in production: the tenant binding
added to `quotes-service`'s expiry poller in #171 is real code in a process that
has no container.

**The Argo CD path is not a deployment route.**
`infrastructure/k8s/argocd-application-set.yaml` points at
`github.com/nexus-crm/nexus-crm.git`, which is not this repository, renders a
single generic chart (`infrastructure/helm/nexus-crm`) with `service.name` as a
parameter, and still lists `deals-service` among its elements. Anyone who synced
it would deploy the wrong repository and then fail to pull a
`nexus-deals-service` image that CI has never built. The deploy is the compose
path above; do not reach for the other one.

### Database order

The deploy does these in order and stops at the first failure:

0. the plan. Before it changes anything, `deploy.sh` prints the repository, the
   tag, the env file and the resolved posture per database (`rls posture` and
   `rls per-db`). Capture that output into the deploy record and read the
   posture table against the fixed list above: if a database is about to be
   raised while a sweep on it is unfixed, stop here. This is the control that
   does not depend on anyone reading the section below;
1. migrations, as the owning role (`POSTGRES_USER`). A service migration can
   enable RLS on its own tables, and ticket-service's does: see the table below;
2. `scripts/db/apply-rls.sh` — at posture `role-only` it creates the non-owner
   `nexus_app` role, sets its password from `POSTGRES_APP_PASSWORD` and grants
   it; at `policies` and `enforced` it also installs the tenant policies and
   verifies the catalog. It needs `psql` on the host (`provision.sh` installs
   `postgresql-client`) and one `--database` owner URL per database, which the
   deploy derives from the rendered compose config. A missing script stops the
   deploy unless `NEXUS_ALLOW_MISSING_RLS=1` (throwaway hosts only);
3. `scripts/prod/verify-rls-posture.sh` — reconciles the installed catalog
   against `NEXUS_RLS_POSTURE` and stops the deploy on any difference;
4. `docker compose up`.

The application connects as `POSTGRES_APP_USER` (`nexus_app`), a role that is not
a superuser, has no `BYPASSRLS` and owns no tables. That is what makes the
policies apply to it, and it is also why a deploy that never creates the role
cannot serve at all: every service's `DATABASE_URL` is built from that variable,
so there is no configuration in which the application quietly runs as the owner.

### What the deploy installs: the tenant-isolation posture

The posture is an explicit input, `NEXUS_RLS_POSTURE`, and `deploy.sh` refuses a
value it does not understand. It is not inferred from which script happened to
run, and it is not a side effect of a flag someone remembers.

| `NEXUS_RLS_POSTURE` | What it installs | What it means for the product |
| --- | --- | --- |
| `off` (default) | nothing | The application role is **not created**, and every service connects as `nexus_app`, so on a host that has never had the role the posture gate stops the deploy. A deploy at this posture cannot succeed on a fresh host. |
| `role-only` | `nexus_app`, its password and grants | Request paths work. No policies are installed, so the database does not restrict by tenant anywhere except the four ticket tables whose own service migration enables RLS. **The five cross-tenant sweeps do not start**: their per-table grants live in `INSTALL_COMMON`, which this posture does not install, so `preflight.sh` fails on this posture. |
| `policies` | the above, plus the tenant policies | Isolation is real for every table with a `tenantId` column. Every route that reads one must set `app.current_tenant_id` inside its transaction, or it reads zero rows and its writes are rejected. |
| `enforced` | the above, plus `FORCE ROW LEVEL SECURITY` | Adds nothing for `nexus_app`, which `ENABLE` already binds. It extends the policies to the table owner, and matters only if a service ever connects as the owner. |

`NEXUS_APPLY_RLS=1` and `NEXUS_RLS_ENFORCE=1` are still honoured as aliases for
`policies` and `enforced`, so an older runbook does not silently come to mean
something else.

`NEXUS_ALLOW_ROLE_ONLY=1` is the one exception to the `role-only` refusal. It
turns that failure back into a warning, for a disposable host only, and it has to
be set explicitly in the environment of the deploy: nothing else downgrades it,
and the launch posture stays `policies`.

#### Per-database posture

`NEXUS_RLS_POSTURE` is the default for the whole fleet. A database that should
not follow it is named in `/etc/nexus/rls-posture.conf`
(`NEXUS_RLS_POSTURE_FILE`), one line per database, posture first:

```
# <posture> <database name>
#
# Raising a database here to `policies` or `enforced` binds every background job
# that reads it, not only its request path: a sweep that does not bind a tenant
# then reads zero rows and does nothing, with no error and no log. Name a
# database at `policies` or `enforced` only when every sweep on it is fixed. The
# list is under "Precondition on any posture change", below, and as of this
# document none of them is. These are safe today:
role-only   nexus_crm
role-only   nexus_ticket
role-only   nexus_knowledge
```

The file is keyed on the database name, not the URL, so it carries no password
and reads the same on any host. A database the file does not name keeps
`NEXUS_RLS_POSTURE`. `--database URL=POSTURE` does the same thing for a one-off
run of `scripts/db/apply-rls.sh` or `verify-rls-posture.sh`.

`scripts/db/posture.sh` is the only place that decides which posture a database
gets; the apply step, the gate and the deploy plan all resolve through it, so
they cannot disagree about what a database was told. The deploy prints the
resolved table before it applies anything, and a posture file that does not
parse stops the deploy: a database that silently fell back to the default is
worse than a deploy that refused.

`off` for one database does not mean "skip the policies", it means this deploy
installs nothing there, and the gate treats it that way: at `off` it asserts
only that no policy exists beyond the service-migration tables and that
`nexus_app` is not privileged. `role-only` is the posture for "the role and its
grants, and no policies".

`ENABLE ROW LEVEL SECURITY` alone already binds a non-owner role. `FORCE` only
extends the policies to the table owner. Because every service connects as
`nexus_app`, the switch that empties the product is installing the policies at
all, not forcing them: with policies installed and no tenant set, connected as
`nexus_app` exactly as the service `DATABASE_URL`s do, `SELECT count(*)` returns
0 and `INSERT` raises `new row violates row-level security policy`.

#### What the policies cover: the database list

There is no list of databases in this repository, and nothing sets
`NEXUS_RLS_DATABASES`. The set is computed at deploy time: `nexus_owner_db_urls`
in `scripts/prod/lib.sh` parses the merged compose configuration and takes every
distinct database name that appears in a `postgresql://` URL in it, and both
`deploy.sh` and `scripts/ci/cold-start-gate.sh` pass that set to
`scripts/db/apply-rls.sh` as `--database`. The compose files are the definition.
A database named in a service's environment is in the list the next time the
deploy runs, with nothing else to change and nobody to tell.

This is what that computes to on `cdb06862`. It is reproduced with:

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile prod config --format json \
  | jq -r '.. | strings | select(test("postgresql://.*/[^?\"[:space:]]+"))
           | capture("postgresql://.*/(?<db>[^?\"[:space:]]+)").db' | sort -u
```

Thirty-three databases. The third column is whether the service that owns the
database calls a tenant-scoping helper (`createTenantScopedClient`,
`enterTenantScope`, `runInTenantScope`, `withCrossTenantSession`) anywhere in its
non-test source, which is the check the next section asks for. It is a grep of
that service's own directory, not a claim about how it queries.

| database | owning service | binds a tenant |
| --- | --- | --- |
| `nexus` | `keycloak`, `pgbouncer` (not application services) | - |
| `nexus_accounts` | `outbox-relay` only | - |
| `nexus_activities` | `activities-service` | **no** |
| `nexus_analytics` | `outbox-relay` only | - |
| `nexus_approval` | `approval-service` | **no** |
| `nexus_audit` | `audit-consumer` | **no** |
| `nexus_auth` | `auth-service` | yes |
| `nexus_billing` | `billing-service` | **no** |
| `nexus_blueprint` | `blueprint-service` | yes |
| `nexus_cadence` | `cadence-service` | **no** |
| `nexus_campaign` | `campaign-service` | **no** |
| `nexus_chatbot` | `chatbot-service` | yes |
| `nexus_comm` | `comm-service` | yes |
| `nexus_contacts` | `outbox-relay` only | - |
| `nexus_crm` | `crm-service` | yes |
| `nexus_data` | `data-service` | **no** |
| `nexus_document` | `document-service` | **no** |
| `nexus_email_sync` | `email-sync-service` | **no** |
| `nexus_finance` | `finance-service` | **no** |
| `nexus_incentive` | `incentive-service` | **no** |
| `nexus_integration` | `integration-service` | **no** |
| `nexus_knowledge` | `knowledge-service` | **no** |
| `nexus_metadata` | `metadata-service` | **no** |
| `nexus_notes` | `notes-service` | **no** |
| `nexus_notification` | `notification-service` | **no** |
| `nexus_planning` | `planning-service` | **no** |
| `nexus_portal` | `portal-service` | yes |

### Sweeper credentials: one URL per database

A service whose background work has to read across tenants (`blueprint-service`'s
SLA poller today) connects with a second, distinct role, `nexus_sweeper`, using
`SWEEPER_DATABASE_URL`. Three rules about it:

- **One `SWEEPER_DATABASE_URL` per service, pointing at that service's own
  database.** The role is a cluster-wide object; a single URL shared between
  services would let one service's sweep read every other service's tables, which
  is the exact reach the per-database split exists to prevent. It is also silent:
  both sweeps start, both pass their grant checks, and the only symptom is that a
  service can read tables it never declared. The accessor cannot catch it, because
  each service declares its own tables against the same role and the role genuinely
  holds every grant that was ever made to it. The only control is that a second
  sweeper mints a second URL against that service's own database, in a second
  migration that declares its grants.
- **It never falls back to `DATABASE_URL`.** `createCrossTenantClient` refuses to
  start without it, and asserts that the connection actually authenticated as the
  role named in the URL. A sweep that silently ran as `nexus_app` would read every
  tenant with no policy in front of it.
- **The role's grants are declared in code and verified at startup.** The sweep
  names its tables and privileges; the client checks each against
  `has_table_privilege` / `has_column_privilege` before returning, so a missing
  grant stops the service instead of producing a sweep that breaches nothing and
  reports nothing. `BlueprintRecordState` is granted `UPDATE` on three columns
  only (`slaBreached`, `slaBreachedAt`, `updatedAt`); a table-wide grant would let
  a sweep rewrite a record's stage, playbook or tenant.

Each sweep logs one line per run carrying its declared purpose, so a reader of
the logs can tell which cross-tenant read happened and why.
| `nexus_reporting` | `reporting-service` | **no** |
| `nexus_search` | `search-service` | **no** |
| `nexus_storage` | `storage-service` | yes |
| `nexus_territory` | `territory-service` | **no** |
| `nexus_ticket` | `ticket-service` | yes |
| `nexus_workflow` | `workflow-service` | **no** |

Two properties of that list matter more than the rows.

**The migration is catalog-derived.** `20261210120000_tenant_isolation_rls.sql`
builds its table list from `pg_class` and `pg_attribute`, not from a list anybody
wrote, so every table in a listed database that has a `tenantId` column gets a
policy. There is no per-table opt-in to review, and no way to be in the list for
one table and out for another: being in the list is the whole act.

**Being in the list is the compose path only.** The helm and Argo CD path
(`.github/workflows/deploy-argocd.yml`, `infrastructure/helm/`) never runs
`apply-rls.sh`, so a host deployed that way has no policies and no list at all.
Three services in the tree, `deals-service`, `quotes-service` and
`leads-service`, are in neither compose file, so their databases are not in the
table above even though their charts exist; nothing in the compose path covers
them if they are ever deployed some other way.

CI exercises the migration against five databases and no more: `apply-rls.sh` is
run against the test database `nexus_auth`, and
`scripts/verify-tenant-isolation.sh` applies the raw migration to four scratch
databases it creates (the base one, which carries the ticket schema, plus auth,
crm and quotes). The other twenty-eight are never under policies until a real
deploy puts them there.

#### Precondition on any posture change: every listed service binds a tenant

Raising any database in that table to `policies` or `enforced` is refused unless
the service that owns it binds a tenant on its request path. Run this first; the
services it prints are the ones that bind, so a service that owns a database and
is not in the output is the blocker:

```
git grep -lE 'createTenantScopedClient|enterTenantScope|runInTenantScope|withCrossTenantSession' \
  -- 'services/*/src/*' 'services/*/src/**/*' | grep -v '__tests__' | grep -v '\.test\.ts'
```

On `cdb06862` that prints seven services: auth, chatbot, comm, crm, portal,
quotes and ticket. Twenty-three of the twenty-nine services that own a database
in the list are not among them, and at `policies` each of those returns empty
results on its request path and has its writes rejected, with no error and no
log line that says why.

That is the reason this is a precondition and not a cleanup ticket. The launch
posture is `role-only`, where no policies are installed at all and all
thirty-two units work, so nothing on the 17th depends on this. What it changes is
that raising the posture later is a per-service wiring project of twenty-three
services, not a configuration change, and the list of which twenty-three is the
table above rather than anybody's memory.

#### Precondition on any posture change: the background sweeps

Raising a database to `policies` binds every query that has no tenant bound,
including the background jobs. Thirty-two non-test files under `services/`
start a timer on this revision. Read one at a time, they split four ways:

| What the timer does | Files | Timers | Reads zero rows at `policies` |
| --- | --- | --- | --- |
| calls `runCrossTenant` | 12 | 12 | yes |
| calls nothing, and reads the database | 17 | 18 | yes |
| reads as `nexus_relay`, by design | 1 | 1 | no |
| does not read the database | 2 | 2 | no |

To reproduce the split: `git grep -l setInterval -- '*.ts' '*.js'`, drop the
test files, then read each one for `runInTenantScope`, `enterTenantScope`,
`runCrossTenant`, `createTenantScopedClient` or `tenantAls`. Counting by name
is not enough: `deals-service` carries `tenantAls` on its request path and
still scans deals with nothing bound, so it belongs in the second table.

Nothing here blocks December 17. At `role-only` no policies are installed and
all thirty-two work. This is the precondition for a later raise, and the raise
is eighteen timers across seventeen files that nobody would guess from a
sentence of prose.

The rule, stated once: **a database may be raised to `policies` or `enforced`
only when every timer below either binds a tenant or is on the fixed list.** A
timer is fixed when it has a mechanism - a role-bound policy on the tables it
reads, the way `nexus_relay` works for the outbox, or a per-tenant loop where
the sweep genuinely needs every tenant's rows. Nothing else counts, and "it
worked when I tried it" is not a mechanism, because at posture `off` or
`role-only` every one of them works.

##### The twelve that call `runCrossTenant`

Thirteen call sites in twelve files. `runCrossTenant` stops the Prisma
extension adding `where: { tenantId }` but does not touch the database policy,
so under `policies` each of these reads zero rows and does nothing, with no
error. The line is the `setInterval` that starts the unit.

| Call site | Where | Fixed? |
| --- | --- | --- |
| crm rotten-deal sweep | `services/crm-service/src/lib/rotten-deals.poller.ts:118` | no |
| crm stale-enrichment sweep | `services/crm-service/src/lib/stale-enrichment.poller.ts:124` | no |
| crm AI re-scoring | `services/crm-service/src/lib/ai/scoring.poller.ts:82` | no |
| billing renewal and dunning | `services/billing-service/src/lib/subscription.poller.ts:688` | no |
| activities reminders | `services/activities-service/src/lib/reminders.poller.ts:188` | no |
| ticket SLA breach scan | `services/ticket-service/src/index.ts:103` | no |
| blueprint SLA breach scan | `services/blueprint-service/src/workers/sla-poller.ts:137` | no |
| comm sequence-step advance | `services/comm-service/src/lib/sequence.poller.ts:79` | no |
| comm email outbox drain | `services/comm-service/src/lib/outbox.poller.ts:82` | no |
| integration webhook delivery | `services/integration-service/src/workers/webhook-delivery.poller.ts:59` | no |
| cadence step runner | `services/cadence-service/src/services/queue.service.ts:286` | no |
| planning forecast snapshot | `services/planning-service/src/lib/forecast-snapshot.poller.ts:45` | no |

The planning sweep is the thirteenth call site: it runs one pass at startup
before the interval, at `services/planning-service/src/lib/forecast-snapshot.poller.ts:43`.

##### The seventeen files that call nothing

Eighteen timers in seventeen files. None binds a tenant and none calls
`runCrossTenant`, so under `policies` every query they make is filtered by
`"tenantId" = nexus_current_tenant()` with nothing set, and each one reads
nothing and does nothing, with no error. Most swallow the empty result and log
nothing at all.

| Unit | Where | Fixed? |
| --- | --- | --- |
| approval escalation sweep | `services/approval-service/src/services/escalation.worker.ts:41` | no |
| data scheduled-job runner | `services/data-service/src/jobs/data-job.poller.ts:37` | no |
| data recycle-bin retention purge | `services/data-service/src/jobs/retention.job.ts:23` | no |
| deals rotten-deal scan | `services/deals-service/src/index.ts:72` | no |
| email-sync mailbox sync | `services/email-sync-service/src/index.ts:120` | no |
| email-sync calendar sync | `services/email-sync-service/src/index.ts:140` | no |
| incentive leaderboard refresh | `services/incentive-service/src/services/contests.service.ts:76` | no |
| quotes expiry sweep | `services/quotes-service/src/lib/quote-expiry.poller.ts:117` | no |
| reporting saved-report schedules | `services/reporting-service/src/lib/schedule-runner.ts:326` | no |
| reporting pipeline snapshot | `services/reporting-service/src/lib/snapshot.job.ts:121` | no |
| storage orphan-file cleanup | `services/storage-service/src/lib/orphan-cleanup.poller.ts:117` | no |
| workflow resume-at poller | `services/workflow-service/src/index.ts:157` | no |
| workflow escalation sweep | `services/workflow-service/src/services/escalation.ts:458` | no |
| workflow journey engine | `services/workflow-service/src/services/journey-engine.ts:268` | no |
| workflow rule scheduler | `services/workflow-service/src/services/rule-scheduler.ts:173` | no |
| workflow schedule trigger | `services/workflow-service/src/services/schedule-trigger.ts:165` | no |
| workflow scheduled actions | `services/workflow-service/src/services/scheduled-actions.service.ts:458` | no |
| workflow SLA scanner | `services/workflow-service/src/services/sla-scanner.ts:31` | no |

##### The three timers that are in neither table

- `services/outbox-relay/src/relay.ts:108` drains every service's
  `OutboxMessage` as `nexus_relay`, which holds `SELECT` and `UPDATE` and a
  permissive policy of its own (see below). It is the one cross-tenant reader
  the design allows. Do not move it onto `nexus_app` and do not give it a
  tenant.
- `services/outbox-relay/src/dlq-replay.ts:75` replays Kafka dead letters. It
  imports `kafkajs` and nothing else and opens no database connection, so there
  is no policy for it to hit.
- `services/realtime-service/src/socket/rate-limit.middleware.ts:32` sweeps an
  in-memory `Map` of socket counters. There is nothing to bind; do not add a
  tenant binding to a rate limiter.

`auth-service` and `ticket-service` are the only services that bind a tenant on
their request paths, so they are the only databases that can be raised without
touching these tables - and ticket's own SLA scan is in the first one, so
ticket is enforced-minus-one, not enforced. Enforcing any other database
silently turns off renewals, reminders, SLA scans, webhook delivery, quote
expiry, report schedules and the rest.

Update these tables when a mechanism lands, not when a timer is believed to
work.

#### The one cross-tenant role: `nexus_relay`

`outbox-relay` drains the `OutboxMessage` table of every service database as one
process with no tenant in scope. As `nexus_app` it reads zero rows and delivers
nothing, silently, so it has a role of its own:

- `nexus_relay` is `NOBYPASSRLS` and owns nothing. It holds `SELECT` and `UPDATE`
  on the outbox tables and no other table privilege anywhere.
- Each outbox table carries one extra permissive policy, `nexus_relay_outbox`,
  bound to `nexus_relay` only, `USING (true) WITH CHECK (true)`. Permissive
  policies are OR'd, so this widens the relay and nothing else.
- The policy variant is used everywhere rather than `BYPASSRLS`, for three
  reasons: it gives away the outbox tables rather than every table in every
  database the relay can reach; a policy bound to a role cannot be assumed by a
  connection that is not that role; and it needs no superuser, so a managed
  cluster can install it.
- `scripts/prod/preflight.sh` fails when any connection string other than
  `outbox-relay`'s names `nexus_relay`, and fails when none does. The gate then
  proves the capability itself: it logs in as `nexus_relay` and counts the outbox
  rows the owner counts, because a grant that exists is not a query that works.

After the security step and before anything starts, `scripts/prod/verify-rls-posture.sh`
reconciles the installed catalog against the declared posture: that `nexus_app`
exists, can log in, is not `SUPERUSER` or `BYPASSRLS` and owns no table; and that
the tables carrying a `tenant_isolation` policy are exactly the ones the posture
explains, printed by name. A difference stops the deploy. Without that gate "RLS
is off" is an absence; with it, it is a statement about named tables.

### Which services bind a tenant

Three columns per service: the role its `DATABASE_URL` uses, whether its own
schema has RLS enabled by one of its migrations, and whether its source binds a
tenant (`createTenantScopedClient` / `enterTenantScope` / `runInTenantScope` /
`withCrossTenantSession`). `ticket-service` is the only row with all three, and
the rows without a bound tenant are the work list: at posture `policies` every
one of them reads zero rows.

Measured on `cdb06862` with the command in the precondition section above. The
column said `no` for chatbot, comm, crm and portal until this revision, because
the table was written before those four conversions landed; it is a measurement
of a tree that moves, so re-run the command rather than trusting the column.

#### The shape every conversion takes

Three rules, in the order that matters. If you read only one, read the first.

1. **Never bind a policy to a role the service's API also uses.** A policy is the
   only mechanism here that widens what a connection can see, so it belongs to a
   credential that does nothing else. A service whose `DATABASE_URL` also
   carries its API traffic gets a per-tenant loop, not a policy.
2. **Per-tenant loop with a tenant-bound session, plus one narrow cross-tenant
   enumeration.** Preferred, because its failure is loud: a loop that forgets to
   bind the tenant throws `TenantContextError`, where a second client reading
   with the wrong credential returns zero rows and reports success. The
   enumeration ("which tenants have work") is the only cross-tenant read a loop
   needs: one query, one table.
3. **A role-bound policy only for a single global queue that genuinely cannot
   decompose.** `outbox-relay` is the only one, and it qualifies for a specific
   reason: it is one process draining one table across every tenant, with no
   request and no tenant in scope, so there is no per-tenant unit of work to loop
   over. Everything else decomposes, so everything else is rule 2.

`auth-service` binds a tenant as of #42, and its email-lookup policy
(`20261211150000_auth_email_lookup_policy`) is dormant until policies are
installed, because nothing enables RLS on `User`.

| Service | `DATABASE_URL` role | RLS-enabled tables in its schema | Binds a tenant |
| --- | --- | --- | --- |
| `activities-service` | nexus_app | none | no |
| `analytics-service` | no database URL | none | n/a |
| `approval-service` | nexus_app | none | no |
| `audit-consumer` | nexus_app | none | no |
| `auth-service` | nexus_app | none | yes |
| `billing-service` | nexus_app | none | no |
| `blueprint-service` | nexus_app | none | no |
| `cadence-service` | nexus_app | none | no |
| `campaign-service` | nexus_app | none | no |
| `chatbot-service` | nexus_app | none | yes |
| `comm-service` | nexus_app | none | yes |
| `crm-service` | nexus_app | none | yes |
| `data-service` | nexus_app | none | no |
| `document-service` | nexus_app | none | no |
| `email-sync-service` | nexus_app | none | no |
| `finance-service` | nexus_app | none | no |
| `graphql-gateway` | no database URL | none | n/a |
| `incentive-service` | nexus_app | none | no |
| `integration-service` | nexus_app | none | no |
| `knowledge-service` | nexus_app | none | no |
| `metadata-service` | nexus_app | none | no |
| `notes-service` | nexus_app | none | no |
| `notification-service` | nexus_app | none | no |
| `outbox-relay` | nexus_relay | none | n/a |
| `planning-service` | nexus_app | none | no |
| `portal-service` | nexus_app | none | yes |
| `realtime-service` | no database URL | none | n/a |
| `reporting-service` | nexus_app | none | no |
| `router-coprocessor` | no database URL | none | n/a |
| `search-service` | nexus_app | none | no |
| `storage-service` | nexus_app | none | no |
| `territory-service` | nexus_app | none | no |
| `ticket-service` | nexus_app | `SupportQueue`, `RoutingRule`, `CsatSurvey`, `TicketArticle` | yes |
| `web` | no database URL | none | n/a |
| `workflow-service` | nexus_app | none | no |

### The two claims the smoke test proves

`scripts/prod/tenant-smoke.sh`, run by `deploy.sh` after the health gate, proves
two claims separately. Neither is evidence for the other, and the plan records
them in these words:

1. **The product works in the configuration this deploy ships.** Proven by an
   ordinary user journey against the deployed edge: register a workspace, create
   an account and a contact, read the contact back by id and in a search. That is
   the shipped shape: a non-owner application role, and no policies installed by
   the deploy.
2. **That same configuration has no database-level tenant isolation.** Proven
   from the catalog: no database carries a `tenant_isolation` policy beyond the
   four ticket-service tables whose own migration enables it, and the role the
   services connect as is a non-owner without `SUPERUSER` or `BYPASSRLS`, so no
   policy binds it. The cross-tenant read (a second workspace asking for the
   first workspace's contact by id, and searching for it) returns nothing, which
   shows what actually holds the line: application-level tenant scoping, not the
   database. At postures `policies` and `enforced` this claim is not applicable,
   and the test says so instead of claiming it.

If the catalog ever shows row-level security installed, the script reports claim
2 as refuted rather than reinterpreting it, because that is a different
configuration from the one this test was written for. A smoke test that proves
only the first claim passes just as happily on a system with no isolation at all.

### The smoke fixtures, and how to sweep them

The test does **not** create tenants per run. It uses two fixed workspaces,
created on the first run and signed into on every later run:

| Fixture | Identifier |
|---|---|
| workspace A | `nexus-smoke-fixture-a`, email `nexus-smoke-fixture-a@smoke.invalid` |
| workspace B | `nexus-smoke-fixture-b`, email `nexus-smoke-fixture-b@smoke.invalid` |
| account (in A) | `nexus-smoke-fixture-account (created by tenant-smoke)` |
| contact (in A) | `nexus-smoke-fixture contact`, email `nexus-smoke-fixture-contact@smoke.invalid` |

Everything the test owns carries the prefix `nexus-smoke-fixture`, so the sweep
is one search for that string: account and contact search for
`nexus-smoke-fixture` in the UI, or `name ILIKE 'nexus-smoke-fixture%'` and
`email ILIKE 'nexus-smoke-fixture%'` against the databases. Delete them only
when retiring the smoke test — the next deploy recreates them, which on a live
database means the fixtures come back and the sweep has to be run again.

A fixture lookup that finds more than one workspace for a fixture email, or more
than one account or contact under the prefix, fails the run instead of creating
another: an ambiguous fixture is a question for a person, not something the
deploy should resolve by adding a third.

### blueprint-service health is a hard precondition

Every deal stage move validates over HTTP against blueprint-service
(`deals.service.ts` → `blueprint-client.ts`). With blueprint-service down, a
won/lost move is always refused, and other moves are refused unless a 45s cache
positively knows the transition needs no blueprint. Its health is therefore a
precondition, not a nice-to-have:

* `preflight.sh` fails if `blueprint-service` is missing from the prod compose
  service list.
* `health-gate.sh` refuses the release unless `blueprint-service` is healthy and
  answers `/health`; the deploy then rolls back instead of recording a
  known-good release nobody can move a deal on.

### Useful flags

| Flag | Use |
|---|---|
| `--dry-run` | full rehearsal, no changes |
| `--yes` | no interactive confirmation |
| `--tag <ref>` | deploy a specific image tag (default: HEAD commit) |
| `--images build` | build images on this host instead of pulling |
| `--skip-backup` | skip the pre-deploy snapshot (records that it did) |
| `--skip-migrations` | only for re-running an already-migrated release |
| `--no-rollback` | do not roll back automatically on failure |
| `--timeout <s>` | health wait budget, default 600 |

---

## 4. Rollback

Automatic on a failed start or a failed health gate. Manual:

```sh
cd $NEXUS_DIR
sudo scripts/prod/rollback-drill.sh            # is the recorded target still deployable?
sudo scripts/rollback.sh                       # do it
```

`rollback-drill.sh` checks that the recorded release still parses, that its tag
is safe, that every image for that tag is still in the registry, and that compose
renders at that tag. It touches nothing. `scripts/rollback.sh` performs the
rollback, then verifies with the same health gate the deploy uses.

A rollback restores code. It does not undo migrations. That is what the
pre-deploy snapshot is for:

```sh
scripts/db/pg-restore-drill.sh --dir /var/backups/nexus/snapshots/pg-pre-deploy-<utc>
```

Run the drill first. It restores into scratch databases and compares row counts
with the manifest, so you find out the snapshot is good before you point
production at it.

---

## 5. Backups and restore proof

| Job | Schedule | Command | Proof it ran |
|---|---|---|---|
| Nightly full backup (Postgres, ClickHouse, Meilisearch, MinIO), age-encrypted, uploaded off-host | daily 03:15 UTC | `scripts/nexus-backup.sh` | artifact in `/var/backups/nexus/nexus-backup-*.tar.age` and off-host |
| Pre-deploy Postgres snapshot, verified by restore | every deploy | `scripts/db/pg-backup.sh --label pre-deploy` | `snapshots/pg-pre-deploy-*/manifest.json` |
| Weekly restore drill, both artifact kinds | Sunday 04:30 UTC | `scripts/prod/backup-verify.sh` | `/var/log/nexus/backup-verify-*.json` |
| Freshness check, alerts when anything is stale | hourly | `scripts/check-backup-freshness.sh` | Alertmanager `NexusBackupStale` / `NexusRestoreDrill*` |

Install the schedules once:

```sh
sudo sh scripts/install-backup-timer.sh        # nightly encrypted backup
sudo sh scripts/install-backup-verify-timer.sh # weekly restore drill
sudo sh scripts/install-health-monitor.sh      # 5-min health, hourly freshness
```

Each installer runs a preflight before it schedules anything, so a timer that
would fail immediately is not installed.

Run a drill by hand any time:

```sh
sudo scripts/prod/backup-verify.sh             # newest nightly artifact + newest snapshot
sudo scripts/db/pg-restore-drill.sh            # Postgres snapshot only, fast
```

---

## 6. Health and error visibility

| Layer | What it shows | Where |
|---|---|---|
| Container healthchecks | per-service `/health` | `docker compose ps` |
| Scheduled health check | every service, posts to the alert webhook on failure | `scripts/run-healthcheck.sh`, `nexus-healthcheck.timer` (5 min) |
| Deploy health gate | container health plus a real public request | `scripts/prod/health-gate.sh` |
| Metrics | request rate, 5xx ratio, p95 latency, CPU, event-loop lag | Prometheus `nexus-services` job |
| Alerts | service down, 5xx rate, latency, restart loop, all-targets-down, scrape-targets-missing, watchdog | `infrastructure/prometheus/rules/*.yml` |
| Delivery | webhook, optional Slack and PagerDuty | `scripts/prod/render-alertmanager.sh` |
| Logs | container logs, off-host evidence export | `scripts/export-observability-evidence.sh`, `nexus-observability-export.timer` |

The watchdog alert (`NexusWatchdog`) fires forever on purpose. Route it to a
dead-man's switch: if it stops arriving, alerting is broken, not quiet.

---

## 7. Known limits at go-live

These are real and should be stated, not hidden:

- **Single host.** The app and Postgres share one host. That is one point of
  failure and roughly two concurrent users of headroom. Managed Postgres with
  PITR is the fix; see [STAGING.md](../STAGING.md) section 2.
- **Migrations are forward-only.** There are no down migrations. Rolling back
  code across a schema change requires restoring the pre-deploy snapshot.
- **The first deploy on an existing volume may need a baseline.** If production
  was built with `prisma db push`, the migrate step stops with Prisma P3005 and
  prints the exact `baseline-cutover.sh` command. That is deliberate: silently
  marking migrations applied is how you lose a schema change.
- **Alerting delivery depends on `ALERT_WEBHOOK_URL`.** Without it the stack runs
  and the watchdog fires into a local sink. The deploy warns, it does not block.
- **The GitHub Actions deploy path needs repo secrets.** The operator path above
  does not. With no `SSH_*` secrets the workflow is a green no-op.
- **Quotes do not expire on their own.** The only quote-expiry sweep in the tree
  is `services/quotes-service/src/lib/quote-expiry.poller.ts`, inside the
  decommissioned service above, so it has never run in production. finance-service
  owns quotes now and has no timer; its `auto-quote.consumer.ts` says the
  `quote_expiring` trigger waits on a scheduled scan that has not been written.
  Nothing moves a quote to `EXPIRED` when its validity date passes.

## After the first deploy: the relay's connections, and its auth file

Two things to look at on the first real deploy rather than tune in advance.

**The relay's pools.** `outbox-relay` now connects as `nexus_relay`, its own identity, with its own pool per database: eighteen pools against roughly 97 max connections. Read `pg_stat_activity` by `usename` before changing any number:

```
SELECT usename, count(*) FROM pg_stat_activity GROUP BY usename ORDER BY 2 DESC;
```

If `nexus_relay` is holding more connections than the headroom allows, the number to change is its pool size, not `max_connections`.

**Its pgbouncer entry.** pgbouncer authenticates from its own auth file, not from Postgres, so a role missing from that file fails with "no such user" no matter what the database says. The credential is written into that file at start. If it is wrong, the relay fails at connect, which is the direction you want, but it fails with a message about pgbouncer rather than about the role.
