# Tenant isolation: one accessor, and the rollout

Nexus at `a85ba36`. This is the design that follows the architecture seat's reading. It is a design plus a gate, not a conversion: nothing in `services/` has been changed.

Every number here is a static count from `grep`, `find`, or the gate script itself. No database was available on the machine that wrote this, so nothing here is a measured behaviour. The one live proof that exists is named in section 5 and it is green; see section 5 before you plan anything.

---

## 0. Phase 0, and why it comes first

Thirteen services cannot move until one real worker proves how a deliberate cross-tenant read is expressed after the binding is in place. Mechanism A has no in-code equivalent for it: `tenant-scope.ts` deleted the flag on purpose and says so, and the sanctioned path is a dedicated role with a permissive policy, the way `nexus_relay` works for the outbox.

**The pilot is blueprint-service's SLA poller**, because it genuinely needs it rather than being a synthetic case, and because it already carries the call: `services/blueprint-service/src/workers/sla-poller.ts:138`

```ts
void runCrossTenant('blueprint SLA breach scan spans all tenants', tick);
```

**One thing about that call site that Phase 0 must confront rather than inherit.** The poller is handed `rawPrisma` (`src/index.ts:90`), the client with no extension. `runCrossTenant` works by setting an AsyncLocalStorage flag that the extension's `$allOperations` checks. A client with no extension never runs that hook, so at this call site the wrapper is **decorative**: the sweep is cross-tenant because of the client it chose, not because of the wrapper. Converting the poller to the scoped client is what makes that wrapper load-bearing for the first time, and mechanism A's flag is exactly the mechanism that must not survive the migration.

So Phase 0 has a defined end state, not an open question:

1. the poller runs on the scoped client, so its reads go through the binding;
2. the cross-tenant access is a database role with a policy per table it touches, in the shape `scripts/db/apply-rls.sh` already installs for `nexus_relay`;
3. the `runCrossTenant` import is gone from the file, and the reason string survives as a comment and as a row in the allowlist for the role;
4. it is proved by showing the poller still breaches an overdue record after conversion, not merely that it stopped throwing.

Point 4 is the one that cannot be proved on this machine. See section 9.

The call sites, counted:

```
grep -rnE "^\s*[^*/]*runCrossTenant\(" services/*/src --include=*.ts | grep -vE 'test|spec|import ' | grep -vE '^\S+:\s*(//|\*)' | wc -l
```

gives **12 invocations across 8 services**: planning 2, comm 2, crm 3, and one each in activities, billing, blueprint, cadence, integration. The other 20 hits that a plain grep for the name returns are imports, doc comments and the definition in `prisma-tenant.ts`; `ticket-service/src/index.ts` and `auth-service/src/services/session-auth.ts` each contain only a comment saying the wrapper was removed. That matters for the week: Phase 0 is twelve sites, not twenty-six, and the three inside services that use both mechanisms are crm (3) and comm (2), with ticket already converted away from the wrapper.

---

## 1. The hole, stated plainly

There are not three tenant mechanisms in this codebase. There are four states, and the fourth is the one that matters.

- **17 services use the Prisma extension** (`createTenantPrismaExtension`). It injects `tenantId` into the WHERE clause. Application-level, fail-closed, and invisible to the database.
- **7 services use the scoped client** (`createTenantScopedClient`). It binds `app.current_tenant_id` in the transaction that does the work, which is the setting the policies read.
- **5 services use both at once**, so which client a call site reaches decides whether isolation applies, and nothing records the choice.
- **9 services use nothing at all.** `approval`, `data`, `email-sync`, `incentive`, `knowledge`, `reporting`, `search`, `storage` and `workflow` construct a bare `PrismaClient` and scope every query by hand.

Those nine carry roughly **2,000 hand-written `tenantId` references** (workflow 595, reporting 409, email-sync 282, data 172, knowledge 143, incentive 136, approval 117, search 81, storage 59; an upper bound on filters, because some are type declarations). There is no fail-closed in them. A query that forgets its filter returns every tenant's rows and no error, which is the one failure mode this product cannot afford and cannot see.

The three-mechanism framing hid this, because "uses the extension" and "uses nothing" both look like "does not use the scoped client". The debt register in section 6 therefore has **30 entries, not 25**: the 25 that bind nothing, plus the 5 that only look finished.

### The five that only look finished (class B)

The gate found these on its first run. They were counted as binders in the first census and they are not converted. Each carries both mechanisms; what differs is the seeding.

| service | seeds the request scope? | what the gate fails it on |
|---|---|---|
| `activities` | **no** | A1 extension, A3 no seeding, A4 consumer |
| `crm` | **no** | A1 extension, A3 no seeding, 4 consumers |
| `auth` | yes | A1 extension, A4 consumers, 4 raw-query files |
| `comm` | yes | A1 extension, 2 consumers binding nothing |
| `ticket` | yes | A1 extension, A2 exports `getRawPrisma()` |

So two of the five never seed the request scope, and on the request path they do not bind at all. The other three do seed it and still carry the extension and unbound consumers, which is worse in one specific way: the seeding makes them look done to anyone reading `src/index.ts`, while `src/prisma.ts` still returns a client the database cannot police.

The middleware is not a mechanism. `tenantScopeMiddleware` is one line that calls `enterTenantScope`. It is the HTTP seeder for the scoped client, not a rival to it.

---

## 2. Which one survives, and why

**`createTenantScopedClient`, plus `RLS_SETTINGS`, both from `packages/service-utils/src/tenant-scope.ts`.**

One accessor. Two entrances to it, not alternatives to it: `enterTenantScope` on the request path and `runInTenantScope` for consumers and workers.

Why it wins over the extension, in order of weight:

1. **It binds the thing the policies read.** The extension filters in the WHERE clause, so the database cannot enforce it, and the 14 files that use `$queryRaw`/`$executeRaw` walk straight past it.
2. **It already handles the hard cases.** It wraps `$transaction`, so a caller-managed transaction gets the binding as its first statement. It publishes the ambient transaction, so the outbox row commits on the same connection as the write it announces. The extension has neither.
3. **It has one place where a setting name is spelled.** `RLS_SETTINGS` is the only definition, and the module's own comment forbids retyping one.
4. **It fails closed on the database's terms.** Not on a missing AsyncLocalStorage value: on the actual policy.

### The one gap in the survivor

The extension stamps `tenantId` into `data` on create and update (`prisma-tenant.ts:170-180`). The scoped client binds the session and does not touch `data`. So after conversion, a `create()` that forgets `tenantId` behaves differently at each posture:

- at `policies`, Postgres rejects it with 42501, loudly, which is correct;
- at `role-only`, nothing rejects it and the row lands unscoped, silently.

That is why section 7 is a rule and not advice.

The alternative, adding data-stamping to the accessor, is a change to a shared package during a launch week. Do not do it this week. If the team wants it, it is a separate reviewed change after the 17th, with its own test.

---

## 3. What a conversion looks like, by class

**Class A, extension only (12 services).** One file changes. In `src/prisma.ts`, replace `base.$extends(createTenantPrismaExtension(...))` with `createTenantScopedClient(base)`. Add the preHandler seeding if the service does not have it. Delete the service-local `tenantAls` if it existed only to feed `getTenantId`. Call sites do not change, because the binding is at the client. Every `skipModels` entry is classified in the same change: a global table with no `tenantId` column needs no policy and no skip; a genuine cross-tenant read needs the role-bound path.

**Class C, no mechanism (9 services).** The same client swap, plus the seeding. The hand-written filters stay exactly as they are. Do not remove 400 predicates in the same change that adds the binding: that is two changes in one diff and neither can be reviewed. Double-filtering is harmless and correct. A follow-up deletes them once the gate proves the binding on that service.

**Class B, both clients (5 services).** Delete the extension and the raw accessor. This is the only class where the change removes something a call site currently depends on, so it is the class where the reviewer reads every site that used the raw client. `ticket-service` is the reference: it returns the extended client from `getPrisma()` and exposes `getRawPrisma()` for three call sites.

**Class D, no Prisma (2 services).** `analytics` on ClickHouse and `realtime` on Redis. Neither has a database session to bind. `analytics` needs a tenant predicate in the DDL and every query builder; `realtime` needs the tenant in the Redis key and the socket room name, derived from the verified JWT and never from a client-supplied value. Both are different designs and neither is on this week's critical path.

**Class E, cross-tenant by design (2 services).** `outbox-relay` already runs as `nexus_relay` with a permissive policy per outbox table, and that is the reference implementation, not a service to convert. `audit-consumer` needs the same role-bound path.

### The sweeper mechanism, for every remaining cross-tenant site

Eleven sites in the ordered list are sweeps or intervals, and every one of them is
a place where "read across tenants" is the requirement rather than the bug. The
mechanism is settled; what remains is declaring each sweep, not designing another
one. `blueprint-service`'s SLA poller is the reference, and this is what a
declaration consists of.

**History: the accessor this section described is gone.** `createCrossTenantClient` was
deleted on 2026-12-16 when the last sweep converted (#374), and no service is handed a
`SWEEPER_DATABASE_URL` any more. What a sweep does instead is in the section on the tenant
walk: ask `nexus_active_tenants(<table>)` for the tenants that have work and bind each one
with `runInTenantScope`. The rules below are kept because they explain what the role was
for and why it is still in the deploy with no callers.

**One accessor.** `createCrossTenantClient(createClient, { purpose, tables })` from
`@nexus/service-utils/cross-tenant` connects as `nexus_sweeper` and resolves only
after proving it can do the work it declares. It refuses, rather than warns, when:
`SWEEPER_DATABASE_URL` is unset (it never falls back to `DATABASE_URL`); the purpose
is empty; the table list is empty; a tenant is already bound in the ambient scope
(so using it in a request path crashes instead of reading every tenant); the URL's
username is not the role the connection actually authenticated as; a declared grant
is missing; or a table-wide `UPDATE` is declared alongside `updateColumns`. Each
refusal names what is missing.

**One role, one database.** `nexus_sweeper` is a cluster-wide object, so the URL is
per service and points at that service's own database. One URL shared between
services gives the first service's sweep every other service's tables, which is the
exact reach the per-database split exists to prevent. A second sweeper means a
second URL, minted against that service's database, and a second migration that
declares its grants.

**The declaration is the grant.** `tables` names each table and its privileges, and
`updateColumns` narrows an `UPDATE`. The migration grants exactly that and nothing
more: `SELECT` table-wide (a `findMany` with no select list needs every column),
`UPDATE` on the named columns only. `updatedAt` must be listed whenever the write
goes through Prisma, because `@updatedAt` puts it in the SET clause and omitting it
fails the claim with 42501 at run time, not at startup.

**The role's inventory is checked by the migration that creates it**, copied from
the relay pair (`20261210120300_relay_role.sql`, `20261210120310_relay_policy.sql`):
no attribute beyond the declared set, owns nothing (an owner is not subject to its
own policies), no role is a member of it (membership hands the reach to every
member), and no policy on its tables is granted to PUBLIC. Each raises.

**Construction is confined.** The gate's A7 check allows `createCrossTenantClient`
only in the files listed in `CROSS_TENANT_CONSTRUCTION_SITES`, checked fleet-wide
rather than only for unconverted services. A new sweep is a new line in that array,
which is a diff a reviewer sees. The worker module constructs; `index.ts` passes the
connection factory.

**Each run says why.** One log line per sweep carrying the declared purpose, the
scanned count and the result, emitted whether or not the sweep found anything. A
sweep that reads across tenants and says nothing in the logs is indistinguishable
from one that never ran.

**What a declaration does not need.** A `tenantId` predicate in the query is still
correct and stays: the role bypasses the policy, so the predicate is the only row
filter left, and removing it because "the role covers it" is how a sweep starts
returning another tenant's rows.

---

## 4. Why the conversion is 142 sites and not 698

The binding lives at the client. A one-line swap in `src/prisma.ts` covers every delegate call in that service, which is 3,600 calls across the fleet. If anyone plans 698 edits, they are planning the wrong shape.

The unit of work is five kinds of site:

| kind | count per service |
|---|---|
| the Prisma client factory | 1 |
| the HTTP preHandler seeding | 1 |
| each Kafka consumer handler | 0 to 9 |
| each sweep or interval | 0 to 11 |
| each raw-query file that constructs its own client | 0 to 4 |

Summed over the 26 Prisma services that need converting: **142 sites**. That is 105 for the 21 services that bind nothing, plus 37 for the five half-converted ones (activities 4, auth 6, comm 8, ticket 6, crm 13). The review surface, which is the number of files containing a Prisma delegate call, is about 270.

---

## 5. How "done" is proved, in three layers, cheapest first

### Layer 1: the gate. Runs with no database. This is what lands tonight.

`scripts/check-tenant-binding.mjs`, wired as `pnpm tenant:check` in `package.json` and as a step in the `quality` job of `.github/workflows/ci.yml`, immediately after `Event contract guard`.

It asserts, for every service that is not in the allowlist:

| id | assertion |
|---|---|
| A1 | `src` does not import `createTenantPrismaExtension` |
| A2 | no service exports a raw or unscoped Prisma accessor |
| A3 | the HTTP entry seeds the scope (`enterTenantScope` or `tenantScopeMiddleware`) |
| A4 | every Kafka consumer file binds a tenant, or carries the counted marker |
| A5 | a file that uses a raw query does not construct its own `PrismaClient` |
| A6 | the client is actually wrapped in `createTenantScopedClient` |

A6 is the one that closes the hole A1 to A5 leave open. Without it, a service that seeds the request scope and constructs a bare `PrismaClient` passes every other assertion: it does not import the extension, exports no raw accessor, has no unbound consumer and no raw query on a bare client, so A1 to A5 are all satisfied while nothing binds the tenant. Test 5 below is exactly that service, and A6 is the only thing that catches it. The gate must certify the presence of the binding, not merely the absence of the mechanisms it replaces.

**What the green means.** The census reads `protected: 32 (owns a database, live), converted: 2, allowlisted: 30`. Green means two of thirty-two services are certified and thirty are recorded as debt. It does not mean the fleet is isolated, and it will not mean that until the allowlist is empty. That sentence is in the gate's own output for exactly that reason.

The allowlist is a debt register, not a permission. It can only shrink: an entry whose service no longer exists fails, an entry whose service already satisfies every assertion fails, and a service that is neither converted nor allowlisted fails. A new service therefore cannot arrive unconverted, and a stale entry cannot outlive its service.

There is exactly one escape, from A4 and A5, and it is deliberately loud: the line `tenant-binding: cross-tenant <reason>`. The gate counts those markers and prints the count on every run, so an escape that grows is visible in CI output instead of silent in a diff.

The gate prints its own census on every run, pass or fail: services, services with a Prisma schema, deprecated and excluded, with no database, converted, allowlisted, violations, cross-tenant markers, and a per-assertion breakdown. A gate that says nothing when it passes teaches nobody what it covers.

#### It has been shown to fail

Three negative tests, each on a copy of the tree, each exiting 1 with the right message:

```
TEST 1  an allowlist entry for a service that does not exist
        FAIL  ghost-service is in the allowlist but services/ghost-service does not exist; delete its entry
        EXIT=1

TEST 2  notes-service removed from the allowlist
        FAIL  notes-service: A1 imports createTenantPrismaExtension (services/notes-service/src/prisma.ts)
        FAIL  notes-service: A3 HTTP entry does not seed the tenant scope (services/notes-service/src/index.ts)
        EXIT=1

TEST 3  chatbot-service added to the allowlist although it is already clean
        FAIL  chatbot-service is allowlisted but already satisfies all five assertions; delete its entry
        EXIT=1
```

```
TEST 4  storage-service removed from the allowlist (bare client, no seeding)
        FAIL  storage-service: A3 HTTP entry does not seed the tenant scope
        FAIL  storage-service: A6 Prisma client is not wrapped in createTenantScopedClient
        EXIT=1

TEST 5  reporting-service removed from the allowlist AND given a correct preHandler
        seeding, so A1 to A5 all pass and the client is still bare
        FAIL  reporting-service: A6 Prisma client is not wrapped in createTenantScopedClient
        EXIT=1
```

On the real tree it passes with `protected: 32, converted: 2, allowlisted: 30, violations: 0`, and exits 0.

### Layer 2: the accessor's own test. Runs with no database.

Mirror `prisma-runtime-role-rls.test.ts` from Marketing OS: assert the accessor throws with no tenant in scope, and assert the runtime-role check refuses a superuser, a BYPASSRLS role, and missing role metadata. Nexus has those role checks in `scripts/prod/tenant-smoke.sh:379-383` but no unit test around them. That test is pure and belongs on every PR.

### Layer 3: behaviour on a real database. This is the one that proves the posture.

`tests/tenant-isolation/isolation.test.ts` already has the right shape and it is better than a copy would be: a negative control that fails if the plumbing is removed, both directions, a by-id cross-tenant read, a cross-tenant write the database rejects, and a refusal with no tenant in scope. CI creates `nexus_isolation` and `nexus_isolation_probe` and runs `scripts/verify-tenant-isolation.sh`.

As each service converts, it gets its own `postgres-<service>-rls.integration.test.ts` in that directory, same shape, pointed at that service's database.

**State of that proof, re-read from the API at 23:55 EET on 11 December 2026, with raw fields:** run `48882138190` on `a85ba360162e0025d6199fd8ac9aea4bfe2d8395`, branch `main`, event `push`, created `2026-12-11T21:43:58Z`. The `Tests` job: `status=completed`, `conclusion=success`, started `21:48:39Z`, completed `21:53:39Z`.

Step 18 `Verify tenant isolation (non-owner probe role)`: `status=completed`, `conclusion=success`, `started_at=21:51:16Z`, `completed_at=21:52:51Z`. That is **95 seconds of wall time**, so it executed rather than being skipped. For contrast, on the last completed main run before it (`e370dbf`, run `48663948361`) the same step reads `conclusion=skipped` with `started_at` and `completed_at` both `22:45:43Z`, a zero-length step. A skipped step is distinguishable from this one by its timestamps, not only by its conclusion.

Steps 17 to 22 on `a85ba36`, all `completed/success` with real durations: 17 `Run tests` 98s, 18 95s, 19 and 20 and 21 under a second each (bash script tests), 22 `Replay every migration chain onto an empty database` 46s. Step 17 passing is a change in the suite itself, not only in the isolation step: on `e370dbf` it failed after 157 seconds and skipped everything after it.

**One trap worth writing down, because it made two readers disagree about the same run.** The run object still reports `status=queued`, `conclusion=null`, because the Docker image-build jobs are still queued and GitHub's run-level rollup has not settled. Anyone reading the run object concludes "still running or inconclusive"; anyone reading the job object sees `Tests` completed green at `21:53:39Z`. The job is the authority for this question and the run object is not.

The critical path is therefore not red. The posture is provable, and a conversion can be verified.

---

## 6. The ordered list

Ordering principle: prove a new idiom on the cheapest service that needs it, then take the money path, then the services where the idiom is hardest, then the four that are a different problem.

| # | service | class | sites | files | why here |
|---|---|---|---|---|---|
| 1 | notes | A | 2 | 2 | smallest possible swap; proves the accessor and the gate on a real service |
| 2 | territory | A | 3 | 3 | adds the consumer idiom once |
| 3 | campaign | A | 3 | 6 | second consumer, different shape |
| 4 | blueprint | A | 4 | 11 | adds one sweep; **done** (`nexus/cross-tenant-sweeper`), and it is the reference for every sweep below |
| 5 | storage | C | 3 | 6 | first service with no mechanism: proves "add a binding where none exists" on something small; **done** (`nexus/tenant-binding-storage`) |
| 6 | search | C | 3 | 1 | smallest Class C; its own comment already says scoping is at the call site; **done** (`nexus/tenant-binding-search`) |
| 7 | finance | A | 7 | 41 | the money path: quotes, invoices, payments, products; 34 upstream references, 30 from web |
| 8 | email-sync | C | 3 | 18 | raw OAuth tokens at rest (INT-01 open), so binding and encryption land together |
| 9 | notification | A | 11 | 8 | 9 consumers, the most in one service outside workflow; proves the consumer idiom at scale |
| 10 | billing | A | 4 | 12 | money-adjacent, 1 consumer, 1 sweep |
| 11 | integration | A | 4 | 19 | third-party credentials and callback state |
| 12 | workflow | C | 21 | 31 | 8 consumers and 11 sweeps: the cross-tenant problem is decided here, and everything after it benefits |
| 13 | reporting | C | 8 | 11 | 6 sweeps, largest route surface (73) |
| 14 | data | C | 7 | 13 | 5 sweeps; import and export, where a cross-tenant scan is most likely to be written by accident |
| 15 | planning | A | 4 | 13 | 36 routes |
| 16 | cadence | A | 4 | 6 | 13 routes, 1 consumer, 1 sweep |
| 17 | approval | C | 4 | 5 | 13 routes, 1 consumer, 1 sweep |
| 18 | knowledge | C | 3 | 5 | 1 raw-query file |
| 19 | incentive | C | 3 | 6 | 15 routes, 1 consumer |
| 20 | document | A | 2 | 5 | last plain swap |
| 21 | metadata | A | 2 | 29 | 29 files but no consumers and no sweeps; its `skipModels` set is the real work |
| 22 | activities | B | 4 | 5 | half-converted; delete the extension, seed the request path, bind its sweep |
| 23 | ticket | B | 6 | 11 | delete `getRawPrisma()`, move 3 call sites and 2 raw files; it already has the best isolation test, so the test bites first |
| 24 | comm | B | 8 | 19 | 2 consumers bind nothing; delete the extension |
| 25 | auth | B | 6 | 28 | identity; highest care, smallest diff. Do it after 22 to 24 have proved the deletion |
| 26 | crm | B | 13 | 87 | largest service, 4 unbound consumers, no request seeding. Last, because by then the idiom is proved |
| 27 | outbox-relay | E | 1 | 3 | already the reference; delete its stale model, document it |
| 28 | audit-consumer | E | 2 | 2 | needs the role path |
| 29 | analytics | D | 1 | 1 | ClickHouse has no RLS |
| 30 | realtime | D | 2 | 2 | Redis and the socket room key |

---

### The derivation, not the headline

The count is a result, and it has to be re-derivable by whoever reads the number:

```
node scripts/check-tenant-binding.mjs --census
```

```
Tenant-binding census. 37 service(s) in services/.

  decommissioned, excluded (3): deals-service, leads-service, quotes-service
  no database, excluded     (2): graphql-gateway, router-coprocessor
  already converted         (2): chatbot-service, portal-service

  class A (12) extension only, client swap:
    billing-service, blueprint-service, cadence-service, campaign-service, document-service,
    finance-service, integration-service, metadata-service, notes-service, notification-service,
    planning-service, territory-service
  class B (5) both mechanisms, delete one:
    activities-service, auth-service, comm-service, crm-service, ticket-service
  class C (9) no mechanism, add the binding:
    approval-service, data-service, email-sync-service, incentive-service, knowledge-service,
    reporting-service, search-service, storage-service, workflow-service
  class D (2) no Prisma (ClickHouse, Redis):
    analytics-service, realtime-service
  class E (2) cross-tenant by design, role path:
    audit-consumer, outbox-relay

  needs work: 30
  closes: 37 = 3 decommissioned + 2 no database + 2 converted + 30 needing work
  of the 30 needing work: 26 are a Prisma client swap (classes A, B, C), 2 hold tenant data
  outside Prisma, 2 are cross-tenant readers needing a role
```

Every number in circulation comes out of that block, and they are all true at different scopes:

| figure | what it counts |
|---|---|
| 37 | every directory in `services/` |
| 35 | 37 minus the two with no database (the denominator) |
| 32 | 35 minus the three decommissioned, i.e. live services that own a database |
| 30 | needs work: the register |
| 28 | 30 minus the two cross-tenant readers, i.e. 26 client swaps plus the two outside Prisma |
| 26 | a Prisma client swap, classes A, B and C |
| 2 | already converted |

Nobody should quote one of these without the scope. The sentence for a human is: **30 services need work; 26 of them are a Prisma client swap, 2 hold tenant data outside Prisma, and 2 are cross-tenant readers that need a role instead.**

---

### Who takes what

The B-to-A direction is proved by the two services already in flight, not by a third seat starting a fourth copy of the same idiom:

| item | service | class | who |
|---|---|---|---|
| 1-3 | notes, territory, campaign | A | wiring seat |
| 4 | blueprint | A | architecture seat |
| 5 | storage | C | architecture seat |
| 6 | search | C | architecture seat |
| 22 | activities | B | PR #128, already open, adds its isolation test |
| 23 | ticket | B | PR #121, already open, adds the SLA sweep role |

`comm` is the only class B service with no open PR and it is deliberately **not** assigned this week: two seats proving one idiom on two services in six days is the serial work there is no time for.

---

## 7. The rollout rule

**Each service's database moves from `role-only` to `policies` in the same change as its conversion, never later.**

Because the scoped client does not stamp `tenantId` into create data while the extension did, a forgotten `tenantId` is rejected loudly at `policies` and lands unscoped and silently at `role-only`. A service converted at `role-only` is a service where the binding exists and the proof does not. That is the exact failure this week exists to remove, so it is not a recommendation and it is not a follow-up ticket.

`scripts/db/apply-rls.sh` already takes `--database URL=POSTURE`, and `/etc/nexus/rls-posture.conf` already holds one `<posture> <database>` per line. So the loop is mechanical:

1. convert one service, in one branch;
2. move that one database from `role-only` to `policies` in the posture file, in the same branch;
3. let Layer 3 prove it on that database;
4. next service.

A failure rolls back one database and one service, never the fleet. That is what makes one-at-a-time landing true at the database level as well as the code level.

Corollary, and it is why the rule is a rule: a conversion PR that touches the posture file for a database other than its own is out of scope and should be sent back.

### The quiet-failure rule

**A poller that stops throwing is not a poller that works.** Every sweep in this codebase is wrapped so a bad tick cannot stop the loop, which means the failure mode after conversion is not an error, it is a `catch` that logs a warning and a worker that looks healthy while doing nothing. `storage`'s orphan poller and `blueprint`'s SLA poller are both shaped this way.

So the proof for either is not "it stopped throwing". It is that the sweep still performs its work after conversion: the SLA poller still breaches an overdue record, and the orphan poller still removes an object with no database row. That proof needs a database, so where it cannot be produced, the branch description says so in those words rather than leaving it implied.

### The verifier rule

**There is one verifier, and it takes a service argument. A per-service script is a thin wrapper that cannot diverge from it, or it does not exist.**

`scripts/verify-tenant-isolation.sh` is that verifier today. It creates and drops `nexus_verify_*` databases and roles, connects twice (owner and non-owner probe role), and asserts the second sees only its own tenant.

PR #119 adds `verify-crm-isolation.sh` beside it. A verifier per service is how a repository ends up with five of them and nobody running any, and it is the same defect this whole week is about: the same idea expressed twice, with the second copy free to drift. So:

- the verifier grows a `--service <name>` argument and a `--all` argument, and the CI step calls `--all`;
- a per-service file, if one is wanted for a local run, is a three-line wrapper that `exec`s the verifier with its own name and nothing else;
- a wrapper that contains an assertion of its own is the bug, because that assertion is not run when the verifier runs `--all`.

When #119 lands, this is cheap to enforce mechanically: a check in the same shape as the gate that fails if any `scripts/**/verify-*-isolation.sh` is longer than a wrapper. It is not in the gate tonight because the gate's five assertions were agreed without it and adding a sixth after the fact is how a gate stops being reviewable.

---

## 8. Wiring

`package.json`:

```json
"tenant:check": "node scripts/check-tenant-binding.mjs --check"
```

`.github/workflows/ci.yml`, in the `quality` job, after `Event contract guard`:

```yaml
      - name: Tenant binding gate
        run: pnpm tenant:check
```

Both are applied in the working tree this design was written from, and the workflow file still parses.

---

## 9. What cannot be proved here

The machine this was written on has node 22, no `node_modules`, no Postgres server and no docker. So:

- I cannot run vitest, so I cannot run Layer 2 or Layer 3.
- I cannot apply a migration, create the probe role, or exercise a policy.
- I cannot read a row back.
- Every number in this document is a static count from `grep`, `find`, or the gate script.

Layer 1 is the only proof that can bite before the 17th without a database, which is why it should land before the first conversion rather than after the third. Layer 3 needs a database, and it has one: the `Tests` job in CI, which is green on main tonight.

One thing I could not check and would want checked: whether the `policies` posture has been exercised on any database other than `nexus_auth` in CI. The workflow applies it to `nexus_auth` only, so a service whose conversion is proved by Layer 3 is proved on a database CI creates fresh, not on the production one. That is the next thing to widen, and it is a workflow change, not a code change.

## 10. What running it changed, and one deploy risk that is not about tenants

Section 9 was written from a machine with no Postgres. On 12 December a PostgreSQL 16.2 server was stood up in the sandbox from a recipe (`/downloads/pg16-recipe-8df8381c.sh`, zonky binaries, no root, no docker), each service's own Prisma migrations were applied, and two sweeps were run for real. Four defects came out of that, and none of them was visible to a reader:

- `has_table_privilege(current_user, $1, $2)` lowercases an unquoted identifier, so every check against a PascalCase Prisma table raised `42P01` instead of answering. The accessor could not have constructed against any real schema, in any service. This is the single strongest argument for the verify script and for running rather than reading.
- A grant list declared as `text[][]` was valid with one row and invalid with three: rows of 4, 3 and 2 elements are a ragged multidimensional array and Postgres rejects the declaration before the block runs.
- A subpath import (`@nexus/service-utils/cross-tenant`) that was never added to the package's `exports` map fails at load in every environment, while every text-based check stays green.
- A sweep whose per-row failures are caught returned a bare breach count, so "no breaches" and "could not write" were the same value. It now returns `{ scanned, breached, failed }` and the interval logs at error when `failed > 0`.

**The deploy risk.** `index.ts` in every service awaits a Kafka producer before it starts listening. With no broker, the process never serves HTTP, so no service in this repository can be started and probed without a broker. Two independent sessions hit this tonight: it is why no proof here exercises a container health probe or a live curl, and it is a real deploy risk, because a broker outage that is slow rather than refused turns into a service that never becomes ready. It is not a tenant issue and it is not on this week's critical path, but it belongs on the post-launch list and nobody will rediscover it from a green test.
