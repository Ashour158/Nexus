# Migration history: what is broken and the plan to clean it up

Status: **not executed**. This is the post-launch plan for the defect found while
fixing the migration driver. Nothing in this document has been applied to the
repository or to any database.

## What was found

Twenty-five of the thirty-three services cannot replay their committed Prisma
migrations on an empty database. The other eight can.

It went unnoticed because production was built with `prisma db push` (no
migration history at all), and the old `scripts/db-migrate-all.sh` swallowed
every failure with `|| echo "Warning: ..."` and then printed a green tick.

The failure classes, with the migration each one dies on (measured on 33
freshly created PostgreSQL 14 databases, `prisma migrate deploy` per service):

### Class A — two baselines that both create the same schema (17 services)

Every one of these ships both `00000000000000_init` and `0_init`. Prisma applies
them in name order, the first creates the schema, the second hits `42P07`
(relation already exists) or `42710` (type already exists).

| Service | Migrations in the directory |
| --- | --- |
| activities-service | `00000000000000_init`, `0_init`, `20260630000001_add_activity_deleted_at` |
| approval-service | `00000000000000_init`, `0_init` |
| cadence-service | `00000000000000_init`, `0_init` |
| chatbot-service | `00000000000000_init`, `0_init` |
| data-service | `00000000000000_init`, `0_init` |
| deals-service (not in the stack) | `00000000000000_init`, `0_init`, `20260519090000_deal_code_field`, `20260520130000_quote_projection`, `20260520150000_quote_projection_governance` |
| document-service | `00000000000000_init`, `0_init` |
| email-sync-service | `00000000000000_init`, `0_init` |
| incentive-service | `00000000000000_init`, `0_init`, `20260704000000_add_metric_counter`, `20260707000000_commission_deal_splits` |
| knowledge-service | `00000000000000_init`, `0_init` |
| leads-service (not in the stack) | `00000000000000_init`, `0_init`, `20260428210000_ai_scoring_fields` |
| metadata-service | `00000000000000_init`, `0_init`, `20260519090000_coding_engine`, `20260713000000_config_export_and_translations`, `20261211000000_environments_and_promotion` |
| notes-service | `00000000000000_init`, `0_init` |
| notification-service | `00000000000000_init`, `0_init`, `20260706000000_notification_preferences` |
| portal-service | `00000000000000_init`, `0_init` |
| quotes-service (not in the stack) | `00000000000000_init`, `0_init` |
| storage-service | `00000000000000_init`, `0_init` |

### Class B — a later migration recreates an object an earlier one made (8 services)

| Service | Migration that fails | Object it collides with |
| --- | --- | --- |
| auth-service | `20260428210000_create_sso_config` | index `SsoConfiguration_tenantId_provider_key` |
| crm-service | `20260428120000_account_hierarchy_stakeholders_dealroom` | table `DealStakeholder` |
| comm-service | `20260428173000_whatsapp_message` | table `WhatsAppMessage` |
| finance-service | `20260428174000_zatca_and_product_ar` | table `ZatcaSubmission` |
| reporting-service | `20260428000000_reporting_engine_prompt29` | table `ReportDefinition` |
| blueprint-service | `20260423160000_init_blueprint` | table `Playbook` |
| integration-service | `20260423150000_init_integration` | type `DeliveryStatus` |
| workflow-service | `20260423130000_add_fork_tracker` | table `WorkflowForkTracker` |

### Class C — a migration file that Prisma cannot read (1 service, fixed)

`services/email-sync-service/prisma/migrations/0_init/migration.sql` was UTF-16LE
with a byte-order mark while every other migration in the repository is UTF-8.
Prisma read it as garbage and reported `P3015`/`P3017` ("could not find the
migration"), which is misleading: the file was there. It has been converted to
UTF-8 with the same SQL content in this change. No database can have that
migration recorded, because it could never be applied or resolved.

## What is in place instead (this change)

`scripts/db/migration-manifest.sh` holds the recorded order and the list of
schemas that exist but are outside the production stack. Both drivers read it:
`scripts/db-migrate-all.sh` (host/CI) and `scripts/prod/migrate.sh` (production,
one-off containers). A schema in the tree that is missing from the manifest is a
hard error, and so is a manifest entry with no schema.

On an **empty** database only, `scripts/db-migrate-all.sh` creates the schema
from the committed `schema.prisma` with `prisma db push` and records every
committed migration as applied, so the database matches the schema and future
migrations deploy normally. It refuses to do this to a database that has any
tables at all: that case is reported as the baseline-cutover failure it is. The
receipt (`--receipt path`) records `"result":"bootstrapped"` per service so a
bootstrapped database is distinguishable from a migrated one afterwards.

Verified on 33 freshly created databases: 33/33 end up with the schema and with
migration history matching their migration directories exactly, and a second run
reports "already up to date" for every service.

This carries a known wart through launch: a bootstrapped database's history says
migrations ran that never did. That is deliberate. Rewriting the histories two
days before launch, on databases nobody has a current snapshot of, is the riskier
trade.

## The cleanup plan (post-launch, one service at a time)

Order: pick the least risky service, prove the sequence on a scratch copy of its
database, then repeat. Nothing here should be attempted without a fresh backup of
the database involved (`scripts/db/pg-backup.sh`).

### Before anything: find out what is recorded where

For each service in the tables above, for every environment (production,
staging, any developer database that matters):

```bash
psql "$SERVICE_DATABASE_URL" -Atc \
  "select migration_name, finished_at is not null as finished, rolled_back_at is not null as rolled_back
     from _prisma_migrations order by started_at"
```

The answer decides the route: a migration recorded in a database must stay in the
repository, because Prisma refuses a database whose history contains a migration
the repository no longer has ("migration found in the database but not in the
local directory"). A migration recorded nowhere can be removed safely.

### Class A, route 1 — the duplicate baseline is recorded nowhere

1. Confirm the query above returns no row for `0_init` in any environment.
2. Delete the directory: `git rm -r services/<svc>/prisma/migrations/0_init`.
3. On a scratch copy of the database, run
   `scripts/db-migrate-all.sh --only <svc>` and confirm it reports "already up to
   date" (the database has the tables; the remaining migrations are the ones
   after the baseline).
4. On a fresh scratch database, run it again and confirm it replays cleanly from
   `00000000000000_init`.

### Class A, route 2 — the duplicate baseline IS recorded somewhere

Leave the directory. Instead make the baseline replayable by making its SQL
idempotent: every `CREATE TABLE` becomes `CREATE TABLE IF NOT EXISTS`, every
`CREATE TYPE` is wrapped in `DO $$ BEGIN ... EXCEPTION WHEN duplicate_object THEN
NULL; END $$;`, every `CREATE INDEX` becomes `CREATE INDEX IF NOT EXISTS`.

That changes the file's checksum, and Prisma refuses a migration whose checksum
changed after it was applied ("migration modified after it was applied"). So this
route needs, in the same window, for every database that recorded it:

```bash
# record the new checksum without re-running the SQL
npx prisma migrate resolve --applied 0_init --schema services/<svc>/prisma/schema.prisma
```

Verify afterwards with `prisma migrate status` (must say "up to date") and with a
full replay on a fresh scratch database.

### Class B — a later migration recreates an object

Same two routes, and the same checksum constraint, but the choice is per object:

- If the object is created by an earlier migration and the later one only repeats
  it, delete those statements from the later migration (route 2 above, including
  the `migrate resolve --applied` step for databases that recorded it).
- If the later migration also adds columns or indexes to that object, keep those
  and guard the creation with `IF NOT EXISTS`.
- If the object is created only by the later migration on databases that never
  ran the earlier one, leave both alone and rely on the bootstrap path.

### Verification for every service touched

```bash
# 1. a fresh database replays the whole history
createdb scratch_<svc>
SERVICE_DATABASE_URL=postgresql://.../scratch_<svc> scripts/db-migrate-all.sh --only <svc>
# expect: migrated and verified, 0 bootstrapped

# 2. the real database is still consistent
SERVICE_DATABASE_URL=<real url> scripts/db-migrate-all.sh --only <svc>
# expect: already up to date
```

Only when both pass for a service should the next one start.

## Order of work, when it happens

1. Class C is already done (it was a file encoding, not a history change).
2. Class A route 1 for the twelve services where `0_init` is recorded nowhere
   (likely most of them, since production has no history at all). These are the
   cheapest wins and they remove the duplicate baselines that confuse every new
   developer.
3. Class B, one service at a time, starting with blueprint-service and
   integration-service (single-object collisions, smallest blast radius).
4. Class A route 2 only for any service where the duplicate baseline turns out to
   be recorded somewhere.
5. Last: switch `scripts/db-migrate-all.sh`'s bootstrap path from default-on to
   `--bootstrap-empty` opt-in, once no service needs it any more.

## What must not happen

- Do not delete a migration directory that any database has recorded, without
  the matching `migrate resolve` in the same window.
- Do not edit an applied migration's SQL without the `migrate resolve --applied`
  step for every database that applied it.
- Do not run any of this without a backup of the database involved, and not on
  launch day.
