# tests/e2e

Two kinds of suite live here, and they prove different things.

| File | What it mounts | What it proves |
| --- | --- | --- |
| `launch-flow.e2e.test.ts` | real auth-service and crm-service route registrations on one Fastify app, over a **fake in-memory store** | routing, validation, permissions and read-back paths for signup, login, contact, account, deal, activity, timeline, stage move. Nothing about the database, the schema or the event chain. |
| `csv-import.e2e.test.ts` | same shape, crm import routes | the import path. |
| `core-loop.e2e.test.ts` | **three real services** (crm, finance, approval) on **three real PostgreSQL databases**, real Prisma clients, real internal HTTP, real outbox relay | lead -> deal -> quote -> discount approval -> order -> invoice -> payment, with every assertion read out of the database rather than out of the service's own response. |

The first two run in `pnpm test` (the `e2e` project in `vitest.workspace.ts`). The
core loop does not: it needs three migrated databases and about ten seconds of
boot, so it runs from its own config and its own command.

```
pnpm test:core-loop
```

CI runs that same command in the test job, after creating and migrating the three
databases. If you are running it locally, that is the whole setup:

```bash
# any PostgreSQL you may write to; the defaults point at 127.0.0.1:55432
export NEXUS_E2E_ADMIN_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/postgres
for db in nexus_e2e_crm nexus_e2e_finance nexus_e2e_approval; do createdb -h 127.0.0.1 -p 55432 -U postgres $db; done

# each service's own migration chain, so the schema is the one a deploy creates
CRM_DATABASE_URL=$NEXUS_E2E_ADMIN_DATABASE_URL/nexus_e2e_crm \
  pnpm --filter @nexus/crm-service exec prisma migrate deploy
FINANCE_DATABASE_URL=$NEXUS_E2E_ADMIN_DATABASE_URL/nexus_e2e_finance \
  pnpm --filter @nexus/finance-service exec prisma migrate deploy
APPROVAL_DATABASE_URL=$NEXUS_E2E_ADMIN_DATABASE_URL/nexus_e2e_approval \
  pnpm --filter @nexus/approval-service exec prisma migrate deploy

pnpm db:generate
pnpm --filter "./packages/**" run build
pnpm test:core-loop
```

The services read `CRM_DATABASE_URL`, `FINANCE_DATABASE_URL` and
`APPROVAL_DATABASE_URL` at boot, and crm-service prefers `CRM_DATABASE_URL` over
`DATABASE_URL`, so set them to the e2e databases and nothing else. The harness
truncates all three before each run.

## The breaks

`breaks.sh` is the part that makes the walk worth having. It copies the tree three
times, breaks one link in each copy, and requires the suite to fail with the
message naming that link:

```bash
cd tests/e2e && ./breaks.sh
```

A break that passes, or that fails somewhere else, is reported `NOT PREDICTED` and
the script exits non-zero. Run it after changing anything the walk covers: it is
the only check on the walk itself.

## What it does not prove

- Kafka's own delivery. `kafkajs` is aliased to `support/kafkajs-inprocess.ts`:
  producer, relay, consumer and handler are the real ones, the wire is not.
- Row level security at the database. The databases are migrated, not given an RLS
  posture; `scripts/verify-tenant-isolation.sh` is the gate for that.
- The browser, the customer portal acceptance link, a payment gateway, and the
  blueprint check on a stage transition.
