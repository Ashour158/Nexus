# Nexus: ultimate goals and the standard each surface must meet

Written 10 December 2026 against `main` at `9b4cded`. The code audit read `37a3505` and `7fbec75`, so where a file is named, the audit read it at one of those two commits and later merges have not been re-read. Deadline: Thursday 17 December 2026. Excluded by instruction, and kept out of every list in this document: marketing, AI, the mobile app.

How to read this.

- Section 2 is where the product stands today. Read it before anything else.
- Every claim about the code names a file, a behaviour, or the test that proves it. Anything I could not verify is marked **unverified**, and stays marked.
- A **hard requirement** is a behaviour a test can fail. A **target** is a number to be confirmed against real traffic. No load has been run against a real deployment, because there is no deployment yet. Every number in this document is either measured and named as measured, or a target and labelled as one. None is invented.

## 1. What Nexus is for

Nexus is a CRM for a company that sells configured products to other companies. It is meant to carry one sale from first contact to a cleared invoice in one place: the pipeline, the quote with its discounts and approvals, the order and contract, the invoice and its tax treatment, and the customer's own view of it through a link.

Who uses it, and what each of them needs from it:

- The seller works the deals they own, moves a deal through stages that refuse to skip required information, and quotes from a price book without leaving the record.
- The sales manager sees forecast, territory and quota without asking anyone for a spreadsheet.
- The administrator adds a field, a custom object, a workflow or an approval chain without a developer.
- Finance approves discounts, issues quotes and invoices, and files tax the way the law requires.
- The customer opens one link, sees one deal, and accepts or signs.
- The operator deploys, and can prove afterwards what shipped and what it does.

A good day in Nexus looks like this. A seller opens the workspace and sees the deals they own with the next action on each. They create a deal, and the deal is not blank: it has a timeline entry, an owner has been notified, and the forecast has counted it once. They move it to Proposal, and the stage refuses because two required fields are empty. They fill them, quote from the price book, and the 18% discount goes to an approver with the amount and the reason attached. The approver approves on their phone. The customer opens the link and accepts. The manager's dashboard shows the number without anyone reconciling it, and finance sees one quote and one invoice that agree to the cent. Nobody in that day sees another company's data, and nobody has to ask an engineer for any of it.

The goals, as outcomes rather than features. Each one has a way to know it is true:

1. **Isolation a customer can be told about.** No query, from any surface, returns another company's row. Known true when the isolation test fails the moment the tenant plumbing is removed, for every service.
2. **One sale, one chain.** A deal created once produces one event, one workflow run, one timeline entry, one notification, one analytics row.
3. **The core loop closes with no manual step.** Lead or account to deal to a blueprint-checked stage to quote to discount approval to order to invoice to payment.
4. **The numbers are true or they say why.** No dashboard shows a zero it cannot explain.
5. **Administration needs no engineer.** Objects, fields, layouts, permissions, workflows, approvals, territories and quotas are set up in the product.
6. **The customer acts without a licence.** A link grants exactly one record, and nothing else.
7. **An outside system can work with the objects it needs,** with credentials that can be limited, expired and revoked.
8. **What shipped can be proved.** One deploy command prints the host, the commit, the image tag and the isolation verdicts, and a failed smoke test rolls the release back.

What is not a goal, now or in this document: marketing automation, AI features, a mobile app. Also not goals before 17 December, for reasons in section 6: a marketplace, a sandbox, migration tooling, entitlement enforcement.

## 2. Where Nexus stands today

Four lists. Nothing here is softened, and nothing is left out because it reads badly.

> **The one that decides the rest.** Tenant isolation is not wired. Deployed as configured, every list is empty and every save fails. With the policies skipped, there is no database-level isolation at all. Every other claim in this document is read in that light.

### Works

- **The service map is real and its owners are clear.** 39 service directories, 30 of them with their own database. crm owns 57 models and 71 routes, finance 50 and 72, metadata 24 and 64, workflow 25 with 8 Kafka consumers, auth 18 and 51, deals 15 and 9.
- **The workflow engine executes.** `workflow-service/src/engine/executor.ts` (392 lines) walks nodes and edges with a cycle cap of 100, persists `WorkflowStep` rows, supports pause, resume, fork and join, and `resumeFromApproval` claims `PAUSED` to `RUNNING` with a conditional `updateMany`, so a duplicate approval cannot resume the same run twice. 18 node types are dispatched.
- **Blueprint and process validation executes, and it is a hard dependency.** `crm-service/src/services/deals.service.ts:1197` calls `lib/blueprint-client.ts:181` on every stage move. With blueprint down, a move into a won or lost stage is always refused, and any other move is refused unless a 45 second in-process cache positively knows the transition has no blueprint (`blueprint-client.ts:145-172`).
- **The metadata engine executes.** Formula engine at 631 lines, custom records, page layouts, custom modules, custom buttons that publish `custom_button.workflow.trigger`.
- **Permissions execute.** Per-route `requirePermission` plus a central URL-derived authorization hook (`packages/service-utils/src/route-authorization.ts`, enforced in `server.ts` preHandler) that covers routes which forgot their own gate. Ownership scoping for the four core objects in `lib/access-context.ts`. Record sharing as OWD plus sharing rules plus manual shares, `lib/sharing.ts`, 288 lines.
- **CPQ executes.** `finance-service/src/cpq/pricing-engine.ts` (966 lines), tax engine 355, quote versioning 272, discount approvals 240, with a handoff to approval-service.
- **Approvals execute.** `requests.service.ts` (586 lines) with ordered steps and all/any/N-of-M quorum, an approver resolver, and an escalation worker.
- **Territories execute.** `rule-engine.ts` (182 lines) behind an internal route; CRM calls it on deal create as fail-open enrichment and publishes `deal.assigned` when the owner changes.
- **The isolation policy SQL is correct.** Proven on a real PostgreSQL 16 as a non-owner role: tenant A sees its own row and only its own row, a cross-tenant read by id returns zero rows, a cross-tenant insert is rejected with `42501`, and with no tenant bound every select returns zero rows and every insert fails. The policy SQL is not the problem; the missing plumbing was.
- **The tenant scope primitive exists on main** (merged as #36, `9b4cded`). `packages/service-utils/src/tenant-scope.ts` binds a tenant per request, runs every model and raw operation inside a transaction that first sets `app.current_tenant_id` transaction-locally, and throws rather than returning empty when no tenant is in scope. The `$transaction` path sets the tenant as its first statement inside the caller's transaction, which was a real defect found by the first wiring.
- **The ticket service is wired and proven.** 23 tests green on a clean tree at `d0bb837` plus the enrichment patch: 8 unit, 5 isolation, 10 through the real ticket HTTP API as the non-owner role. Negative control: drop the wiring and 2 of the 4 API tests fail, the create returns 500 on `42501` and the list comes back empty. That is the production symptom this fixes.
- **The CSAT public link is token-pinned and proven.** The policy predicate is `token = NULLIF(current_setting('app.csat_token', true), '')`, so unset, empty and non-matching all admit nothing, and each is its own test. Tenant B's valid token records an answer on B's survey while A's stays `SENT`, and a raw read with B's token returns nothing of A's.
- **Outbound webhooks are the strongest part of the public surface.** HMAC-SHA256 signature, https-only subscribers, SSRF and private-IP block, 5 attempts with exponential backoff and jitter, 4xx (except 408 and 429) dead-lettered immediately, a delivery log, replay with the same idempotency key, and signing-secret rotation.
- **Public API authentication is sound.** `nx_live_` tokens, tenant-bound, explicit read and write scopes, stored as a SHA-256 hash with a 12 character lookup prefix, shown once, expirable, revocable, compared in constant time, with `Idempotency-Key` replay.
- **The test surface is real where it exists.** 33 e2e tests including a 4 test launch flow, 14 event contract tests, 201 web tests across 25 files including a mount smoke test for each of the 60 settings screens, and the 23 ticket tests above.

### Works, but unproven

- **Everything about a real deployment.** No host exists. The tenant smoke script has only ever run against a stub stack and a fake docker shim: eight harness cases, each with the right verdict. The register, account and contact paths are checked against route schemas, not live services. The blueprint healthcheck assumes `wget` in a `node:20-alpine` image. The database bootstrap has only been run against PostgreSQL 14, not the compose version. First real run is the proof.
- **Login.** It works today only because isolation is off. `POST /api/v1/auth/login` looks a user up by email with no tenant (`auth-service/src/routes/auth.ts:192`, `services/session-auth.ts:134` and `:188`), and `GET /api/v1/auth/workspaces` exists to answer which workspaces an email belongs to. Under enforced isolation both return nothing. A policy keyed on `app.auth_email` is designed and not built, and has no test.
- **Four of the first five services.** crm, knowledge, activities and notes are not wired to the scoped client. Only ticket is.
- **SAML single sign-on.** Present in code (`sso.routes.ts`, passport-saml), with no end to end proof in the audit or in any CI evidence I have. **Unverified.**
- **Interactive reports.** They forward the user's `Authorization` header and work. Under enforced isolation they have not been run.
- **Portal.** The routes exist (`portal.routes.ts:20-58`). They cannot work once policies are on, until each gets a token-pinned policy.
- **Forecast.** `planning-service` starts a deal-forecast consumer and a snapshot poller (`src/index.ts:73-91`), but `forecast-hierarchy.service.ts` fetches its revenue-by-rep leg from analytics with the internal token, so that leg comes back empty. The feature runs and produces an incomplete number.
- **Email sync.** Google Gmail and Google Calendar execute. Nothing else does.

### Broken

- **Tenant isolation is off, or fatal.** Nothing in application code sets the tenant. As configured, `docker-compose.prod.yml` points 30 database URLs at the non-owner role `nexus_app` and `scripts/prod/deploy.sh:243-290` installs the policies on every deploy, so a deploy in that shape ships empty lists and failed writes. Skip the policies and there is no database-level isolation at all: only application code, which 17 services bypass entirely.
- **Cadence email steps never send.** The recipient lookup calls `GET /api/v1/contacts/:id` with `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}` (`cadence-service/src/queue.service.ts:22-50`), a random string in `.env.example:120`, against JWT-gated routes (`server.ts:387-430` only bypasses `/internal/` paths carrying a matching `x-service-token`). Result: 401, the email resolves to null, and the step is recorded `SKIPPED` with "no email found". The cadence looks like it ran.
- **Analytics-backed reports and dashboards return empty rows and look healthy.** `lib/report-engine.ts:173-190` calls `/api/v1/analytics/*` with the internal token against permission-gated routes, gets 401, swallows it and returns empty rows. Scheduled reports have no user JWT at all, so only the `deals` dataset works (`lib/report-engine.ts:229-236`); every other dataset returns an empty result flagged degraded.
- **One deal create publishes two events.** `createDeal` publishes `deal.created` straight to Kafka (`deals.service.ts:523`) and the Prisma extension also writes an `OutboxMessage` that outbox-relay republishes as a second `deal.created` (`crm-service/src/prisma.ts:120-160`). The producer mints a random event id per publish (`packages/kafka/src/index.ts:186`) and the outbox path uses the outbox row id, so no dedupe key can match them. The payloads differ: the direct one carries `dealId`, the outbox one does not. The workflow trigger consumer has no idempotency (`consumers/trigger.consumer.ts:73-99`), so both events start a run. Finance's auto-quote keys on the same event (`consumers/auto-quote.consumer.ts:465`). Analytics writes `p.dealId ?? ''` (`consumers/events.consumer.ts:53`), so the outbox copy lands with an empty deal id.
- **A new deal opens blank.** The timeline reads `Activity` and `Note` rows only (`routes/timeline.routes.ts:65-82`), and `createDeal` writes neither. The deal consumer handles assigned, won, lost, stage_changed, rotten and at_risk but not created (`notification-service/src/consumers/deal.consumer.ts:169-359`), so nobody is told.
- **17 services bypass application-level tenant scoping.** workflow, reporting, analytics, approval, portal, search, storage, data, chatbot, incentive, knowledge, realtime, email-sync, outbox-relay and audit-consumer build a bare `PrismaClient`. They are safe today only because database isolation is not enforced.
- **29 child tables have no `tenantId` column,** so the catalog-derived policy set skips them and a parent's policy does not cover them. Named in the audit: `ContactEmail`, `ContactAddress`, `EmailMessage`, `DuplicateRecord`, `ApprovalStep`, `CadenceStep`, `StepExecution`, `DocumentVersion`, `DocumentPermission`, `DealRoomDocument`, `MutualActionItem`, `WorkflowStep`, `WorkflowForkTracker`, `Session`, `UserRole`, `MfaConfiguration`, and others.
- **35 `queryRaw` and `executeRaw` call sites** run outside the Prisma extension, most in finance and deals. They are covered by nothing but row-level security, which is not in effect.
- **Every public route that resolves its tenant from a token or a payload.** `isPublicRoute` (`server.ts:95`) is only one of two public mechanisms: portal-service passes `publicPrefixes: ['/portal/']` to `createService` (`services/portal-service/src/index.ts:29`). Each of these resolves a tenant from something other than a JWT and returns nothing under policies until it has its own: the deal room public link (`crm-service/src/routes/deal-room.routes.ts:30`, exempted from auto-scoping at `crm-service/src/prisma.ts:16`), the portal token routes (`portal.routes.ts:20-58`), comm tracking (`comm-service/src/routes/webhook.routes.ts:25`), the booking link (`users/:id/availability`, `users/by-booking-token/:token`, `activities/public-meeting`), and the chatbot webhooks (`chatbot-service/src/routes/telegram.routes.ts:21`, `whatsapp.routes.ts:39` and `:50`).
- **Two quote stores, one stale.** `quotes-service` still boots with its own `Quote` table and serves reads from it; nothing copies finance's quotes into it, and the service's own comment says so (`src/services/quote-lifecycle.ts:4-6`). Every quote screen in `apps/web/src/app/api/quotes/*` calls `FINANCE_SERVICE_URL`, so a user does not see the stale store today. It is a backend correctness problem, not a user-visible one.
- **Connectors complete with zero records and no error.** Eight entries in `connector-catalog.ts`; only Google Gmail and Google Calendar execute (`sync.service.ts`). The rest, including Microsoft 365, Slack, Teams and the three marked planned, complete with 0 records and no error. A customer reads that as "connected".
- **Sharing is fail-open when a module has no sharing configuration** (`lib/sharing.ts`). A module nobody configured is visible more widely than its owner would assume.

### Does not exist

- **Marketplace.** The word appears once, as a settings group label ("Channels & Marketplace", `apps/web/src/config/setup-registry.ts:176`), whose items are integrations, mail accounts, API keys, webhooks and AI models. There is no app registry, no third-party identity, no install, listing, review or billing flow, no UI extension host, and no OAuth authorization server for third-party clients. The only `authorization_code` use is an outbound call to Google and Microsoft (`integration-service/src/services/oauth.service.ts:229`).
- **An object-level public API.** `docs/openapi/public-api.v1.yaml` and `public-api.routes.ts` cover quotes, invoices, products, webhooks and `whoami`: 11 paths, 13 handlers. No contacts, accounts, deals, leads, activities, tickets, notes, files or reports. `POST /ext/quotes/{id}/send` and `POST /ext/invoices/{id}/capture` return `202 PENDING_HUMAN_APPROVAL` and do nothing.
- **API versioning and a deprecation policy.** One version, `v1`, no negotiation, no deprecation window, no changelog in code or in `docs/developer-portal/api-guidelines.md`.
- **Per-token or per-tenant rate limits.** Fastify global 300 requests per minute (`integration-service/src/index.ts:76`) and Kong 100 per minute per IP with `policy: local` (`infrastructure/kong/kong.yml`). The seeded "API Volume Tier 2" SKU is enforced by nothing.
- **A published event catalog.** `packages/validation/src/integration.schema.ts` declares `events: z.array(z.string())`. A subscriber cannot know what it may subscribe to.
- **Sandbox.** A SKU exists at $6,000 a year. No implementation.
- **Edition and entitlement enforcement.** `packages/service-utils/src/entitlement.ts` exists with two call sites, both inside billing-service. Nexus effectively ships one edition.
- **Web-to-lead and form capture.** Nothing.
- **SCIM, and OIDC single sign-on.** SAML only.
- **Field-level encryption.** AES-256-GCM is used for stored connector secrets and nothing else.
- **Data residency.** Terraform deploys one region.
- **Partner relationship management.** A customer portal only.
- **Live chat and web engagement.** A shared inbox, WhatsApp and ticketing exist; the website widget does not.
- **Migration off Salesforce, HubSpot and Zoho.** CSV export and import only, with no object-aware importer.
- **Three service directories that are not services.** `contacts-service` and `accounts-service` each contain one `DEPRECATED.md` and no TypeScript; `graphql-gateway` is a router configuration with no server; `router-coprocessor` is a plugin, not a business service.

## 3. The standard for each surface

Each surface states what it must do, what it must perform at, and what has to be true before anyone calls it done. The third list is the one that matters: every item on it is written so a person can check it, and most of them are written so a test can fail.

How performance is written here. A **hard requirement** is behavioural: fail closed, exactly one event, no silent zero, no cross-tenant row. Those are testable today and are not negotiable at any volume. A **target** is a latency or throughput number. No target in this document has been measured against a real deployment, because there is no deployment. Where a number is measured, the measurement is named. The first week on a host is where targets become commitments, and until then a target written down as if it were a benchmark would be a guess wearing a number.

### 3.1 Sign-up and workspace creation

**What it must do.** A person registers with an email and a password, or through SAML, and lands in a workspace that is a real isolation boundary. A workspace holds users, roles, an org chart, and every record that belongs to that company. One person may belong to more than one workspace and must be able to choose. Invitations carry a role. The first admin of a workspace can complete setup without engineering: pipeline, stages, currency, tax, team.

**What it must perform at.**
- Hard requirement: registration, login and the workspace list work with row-level security installed and the app role connecting. This is the one that does not work today, and no amount of application code makes it work.
- Hard requirement: the workspace list returns only workspaces the authenticated person belongs to, proved by a test that adds a second person to two workspaces and checks both directions.
- Hard requirement: a login attempt for an email that exists in no workspace returns the same response as a wrong password, so the endpoint cannot be used to discover which companies are customers.
- Target, unverified: registration to first usable workspace under 60 seconds end to end on the host, measured once the host exists.

**Done when.**
- A policy keyed on `app.auth_email`, set transaction-locally from the normalised email the user just typed, is in place and tested: login succeeds with the app role and policies installed, and a wrong email returns nothing rather than another tenant's user.
- `GET /api/v1/auth/workspaces` returns the correct set for a multi-workspace user under the same enforced configuration.
- A new workspace can be created, its first admin invited, the invitation accepted, and the new user logged in, all with policies installed.
- The tenant smoke test's claim 1 passes on a real host: register, create an account and a contact, read both back by id and in a search, through the edge.

### 3.2 The core sales loop

**What it must do.** Create accounts, contacts and leads; convert a lead into an account, a contact and a deal without creating duplicates; create a deal against a pipeline and stage; move it through stages, where a move is validated by blueprint and by the tenant's own validation rules; record activities and notes on it; see the whole history of the record in one timeline; and have the right person told when something happens to it.

**What it must perform at.**
- Hard requirement: one deal create produces exactly one `deal.created`, one workflow execution, one analytics row carrying a real deal id, one timeline entry, and one notification to the owner. This is the acceptance test for the whole event path and it is written as one test, not five.
- Hard requirement: a stage move into won or lost is refused when blueprint-service is down, and the refusal names blueprint as the cause. Every other move is refused too unless the 45 second cache positively knows that transition has no blueprint. That is intended behaviour, not a defect, and it makes blueprint-service a hard precondition for closing.
- Hard requirement: tenant B cannot read tenant A's deal by id, in a list, in a search, or in an export.
- Target, unverified: a deal list page for a workspace with 50,000 deals returns its first page in under 500ms at the measured pool configuration. Confirm on the host, then fix the number.

**Done when.**
- The duplicate-event fix is in: `createDeal` no longer publishes directly to Kafka, the outbox is the single publisher, and `trigger.consumer.ts` dedupes on event id. A test reads real consumer output, not mocks, and asserts exactly one workflow execution and one analytics row with a non-empty `deal_id`.
- `createDeal` writes the `Activity` row the timeline already reads, and `deal.created` is in the deal consumer's handled set. A newly created deal shows a timeline entry and delivers one notification to its owner.
- Lead conversion creates one account, one contact and one deal, and running it twice does not create a second of any of them.
- The won/lost refusal under blueprint failure has a test that takes blueprint down and asserts the refusal, plus a test that asserts a non-won move still succeeds when the cache knows the transition is clean.

### 3.3 Records and custom objects

**What it must do.** Let an administrator define a custom object with its fields, a page layout, related lists, validation rules, formula fields, auto-numbering and translations, and use it like a standard object: list, detail, search, report, permission and share. Global picklists and custom buttons belong here too. Metadata moves between environments through a reviewed promotion path, not by editing a database.

**What it must perform at.**
- Hard requirement: a formula is evaluated on save, in the same request, and the stored value is the evaluated value. No queue, no eventual consistency.
- Hard requirement: a validation rule that rejects a record returns the rule's own message to the caller, not a generic 400.
- Hard requirement: a metadata change is refused if it would break an existing layout, and the refusal names the layout.
- Target, unverified: a custom object with 100,000 records lists, filters and searches with the same response budget as a standard object.

**Done when.**
- A test creates a custom object with three field types, a layout, a formula field and a validation rule, saves a good record and a bad one, and asserts the computed value and the rejection message.
- A custom button publishes `custom_button.workflow.trigger` and a workflow runs from it, proved by reading the execution row.
- The environments and promotions path (currently in PR #29, not on main) is merged and a promotion that breaks a layout is refused. **Unverified until merged.**
- A custom object is reportable and shareable: it appears in the report dataset list and obeys the sharing configuration, not the fail-open default.

### 3.4 Permissions and sharing

**What it must do.** Answer one question for every request: may this user read, change, share or delete this record, this field, this object. Roles carry permissions; the org chart and territories carry ownership; the object's default sharing sets the baseline; sharing rules widen it; manual shares widen it for one record or one team; record locks stop edits during approval. Field-level permissions hide a field from the response, not just from the screen.

**What it must perform at.**
- Hard requirement: fail closed. A module with no sharing configuration is private, not open. Today `lib/sharing.ts` fails open.
- Hard requirement: a route that forgets its own `requirePermission` is still denied by the central hook, and the coverage guard fails CI when a new route namespace is unmapped.
- Hard requirement: a field a user may not read is absent from the API response, not blanked in the UI.
- Target, unverified: the authorization check adds no more than one database read per request on a warm cache. Measure, then fix.

**Done when.**
- A user without `deal:read` gets 403 on the record by id, sees nothing in a list, in a search, and in an export, and the same test passes for a field-level restriction on the record's amount.
- With default sharing private and no share, a colleague in the same role sees nothing until a share exists; with a share it appears in list and detail and not in another object's related list.
- The sharing default is closed for a module with no configuration, and a test asserts it.
- `route-authz-coverage` is green with every namespace mapped or documented with a reason, and it runs in CI before a merge, not after.

### 3.5 Workflow and blueprint

**What it must do.** Run automation on domain events with idempotency, and run process validation that stops a stage move from skipping what the process requires. Workflow: 18 node types, conditions, delays, approvals that pause and resume, fork and join, a hard cycle cap, and an inspectable execution record. Blueprint: required fields and exit criteria evaluated at the move, with the result binding.

**What it must perform at.**
- Hard requirement: one event, one execution. A duplicate delivery of the same event id starts nothing new.
- Hard requirement: two approvers acting on the same paused step resume the run once, not twice.
- Hard requirement: blueprint down means no deal closes. This is a requirement, not an outage to be worked around, and operations must treat blueprint health as a release precondition.
- Target, unverified: an event is picked up and its workflow started within 5 seconds at the 95th percentile under normal load. Measure on the host, then commit to a number.

**Done when.**
- A duplicate event test: publish the same event id twice, assert one execution row.
- A double-approval test: two approvals arrive for one paused step, assert one resume.
- A blueprint-down test: with blueprint stopped, a won move is refused with a message naming blueprint, and a clean non-won move still succeeds from the cache.
- Every execution can be opened and its steps read, including a skipped step and its reason. Today a cadence step records `SKIPPED` and nobody notices; a skipped step must be visible where a person looks.

### 3.6 CPQ and finance

**What it must do.** Price books, a configurator with rules, kits, guided selling, discount thresholds with approvals, RFQ, quote templates, revisions with a version history, quote to order, subscriptions, tax zones, contracts, invoices, payments, commissions, and ZATCA submission for Saudi invoices. One quote store, server-computed totals, and a document that matches what the API says.

**What it must perform at.**
- Hard requirement: one quote store. `quotes-service` either serves a projection that finance updates, or its read routes are retired. A table nothing writes to must not be served.
- Hard requirement: a discount over the threshold cannot be sent without an approval that records the approver, the amount and the reason.
- Hard requirement: the total on the quote document, the total from the API and the total on the invoice agree to the cent for a seeded multi-currency case.
- Hard requirement: tax is computed from tax zones on the server. No client-supplied total is trusted.
- Target, unverified: a 200 line quote prices and renders in under one second.

**Done when.**
- The seeded multi-currency case above exists as a test and passes, including rounding at the currency's precision.
- A discount approval test: over threshold, no approval, send is refused; approval granted, send succeeds and the approval id is on the quote.
- ZATCA: a submission produces a cleared invoice with the UUID recorded, or fails with the reason returned by the authority. **Unverified**: no evidence exists of a live ZATCA call, only the code path.
- `quotes-service` either has a projection test proving its reads match finance, or its read routes are gone.

### 3.7 Reporting and analytics

**What it must do.** Answer a business question from the records: pipeline by stage, revenue by rep, activity by week, forecast by territory. Every report either returns rows that trace to records, or says why it cannot. Dashboards, saved reports, scheduled delivery, and exports.

**What it must perform at.**
- Hard requirement: no empty-but-healthy response. An empty result and a failed result are distinguishable in the response body, and the UI shows the difference. Today `report-engine.ts:173-190` returns empty rows on a 401 and the dashboard shows zeros.
- Hard requirement: scheduled reports cover every dataset a person can schedule, not only deals.
- Hard requirement: an interactive report run under enforced isolation returns only the caller's tenant's rows.
- Target, unverified: a dashboard of six cards loads in under 2 seconds at 95th percentile. Measure, then fix.

**Done when.**
- For a seeded tenant with 10 deals, the deals dashboard shows 10, the pipeline report shows the same 10 grouped by stage, and both match a direct SQL count.
- A dataset the service cannot serve returns an explicit degraded flag with a reason, and the UI renders that reason instead of a zero.
- A scheduled report for accounts delivers non-empty output for a seeded tenant.
- Every report route runs as the app role with policies installed in a test, and returns the tenant's rows.

### 3.8 Notifications and channels

**What it must do.** Tell the right person when something happens that concerns them, on the channel they chose: in-app, realtime, email, WhatsApp, or a phone call through telephony. Respect preferences and quiet hours. Deliver a message that arrived on WhatsApp into the right conversation and record it against the right record.

**What it must perform at.**
- Hard requirement: exactly one notification per event, to the right user, deduped on event id. A duplicate event must not produce a second notification.
- Hard requirement: every event that a person would act on has a notification: assigned, stage changed, won, lost, rotten, at risk, and created.
- Hard requirement: an inbound WhatsApp message lands in the conversation for its number, and its tenant is resolved from the number, not from a default.
- Target, unverified: in-app notification visible within 3 seconds of the event.

**Done when.**
- Creating a deal delivers exactly one notification to the owner, proved by a consumer-level test reading real output.
- Each of the six existing handled deal events has a test, and `deal.created` is added and tested.
- A duplicate event produces no second notification.
- WhatsApp inbound is routed to the right tenant through a written decision about the number-to-tenant table (see section 7), and a test covers a number that belongs to no tenant.

### 3.9 Portal and public links

**What it must do.** Let a customer act without a licence and without an account: see their quote or deal, accept it, reject it, download a document, answer a satisfaction survey, book a meeting. Each link is a credential. A link grants exactly one record and nothing else, and can be revoked.

**What it must perform at.**
- Hard requirement: with policies installed and the app role connecting, a valid token returns its own row and a token from another tenant returns nothing. Proved today for CSAT, not for the rest.
- Hard requirement: an unset, empty or non-matching token admits nothing. The CSAT predicate shows the shape; every other public route must have the same shape.
- Hard requirement: an expired or revoked token returns 404, not an empty page and not an error page that reveals the record exists.
- Hard requirement: a token never widens to a list. A public route answers one record by its credential.

**Done when.**
- Each public surface has its own token-pinned policy and its own test, both directions: CSAT (done), the deal room public link keyed on `app.deal_room_slug`, the portal token routes keyed on `app.portal_token`, comm tracking keyed on `app.tracking_token`, the booking link keyed on `app.booking_token` and `app.public_user_id`.
- The chatbot webhooks resolve their tenant from the bot or phone number row, and that table is excluded from the catalog-derived policy loop by name, with the reason written in the migration.
- Dropping any one policy makes its test fail. That is the negative control for each.

### 3.10 API and connectors

**What it must do.** Let an outside system read and write the objects it needs with a credential that can be limited and revoked. Today: quotes, invoices, products and webhooks. It must cover contacts, accounts, deals, leads, activities, tickets, notes and reports, with cursor pagination, bulk endpoints, a published event catalog, versioning with a deprecation window, and per-token rate limits. Connectors must move data or say they cannot.

**What it must perform at.**
- Hard requirement: a connector that cannot sync fails with an error naming what is missing. It must not complete with zero records and no error.
- Hard requirement: rate limits are per token, not per IP. Two tokens from one tenant do not share a budget, and one abusive token does not slow another tenant.
- Hard requirement: an event name outside the published catalog is rejected at subscribe time.
- Target, unverified: a page of 200 records returns in under 300ms at the 95th percentile.

**Done when.**
- `GET /contacts`, `/accounts`, `/deals` exist, are scope-gated, and page with a cursor that a test follows to the end of a seeded set.
- An OAuth client can be registered, consented to, refreshed and revoked, and a token issued to it can read only its scopes.
- A rate-limit test: two tokens, one over its budget, the other unaffected.
- Microsoft 365 mail either syncs or fails loudly, and a test asserts the failure text.
- The event catalog is a closed list in validation, and subscribing to a name outside it is refused.

### 3.11 Marketplace

**What it must do.** Nothing today: it does not exist. When it exists it is an app registry with third-party identity, an OAuth authorization server, per-tenant install and uninstall, listings, security review, versioning, entitlement and seat checks, usage metering and billing. A v1 with listings, install, OAuth and review but no revenue share is 8 to 12 weeks, and only after the API and OAuth work, which is 6 to 8 weeks on its own.

**What it must perform at.** Not applicable before it exists. The precondition is the API and OAuth model in 3.10 plus a sandbox.

**Done when.** Out of scope for 17 December. The acceptance test that will matter when it is built: a third-party app installs into one tenant with named scopes, reads only what those scopes allow, can be uninstalled, and its listing carries a version.

### 3.12 Tenant isolation

**What it must do.** Make the database refuse to answer across tenants, not the application code. Every read and write runs inside a transaction that sets `app.current_tenant_id` transaction-locally. Every background path that has no request binds the tenant from the row or the message, or declares itself cross-tenant with a reason. Public routes are pinned by their own token. Child tables carry the tenant. No raw query runs outside the scoped client unless it is declared.

**What it must perform at.**
- Hard requirement: for every service, the same four assertions pass against a real PostgreSQL as the non-owner role: own row visible, another tenant's row by id returns nothing, a cross-tenant insert is rejected with `42501`, and a call with no tenant in scope throws rather than returning empty.
- Hard requirement: the negative control. Remove the wiring and the test must fail. A test that passes without the plumbing proves nothing.
- Hard requirement: no service connects as an owner role once its own test is green. The flip to `nexus_app` is per service, after its test.
- Measured, not a target: the scoped client costs about four times fewer queries per second per connection than the raw client, because each query becomes BEGIN, set_config, query, COMMIT. Measured on local PostgreSQL 16 with a Prisma pool of 5 and a trivial select: concurrency 1, raw p50 0.1ms and 6,250 queries per second against scoped p50 0.5ms and 1,316; concurrency 10, raw p50 1.0ms and 5,263 against scoped p50 5.2ms and 1,695; concurrency 50, raw p50 5.1ms and 10,000 against scoped p50 25.2ms and 1,770. Over a real network that is roughly three extra round trips per query, so a ten query request pays about 15ms at 0.5ms round trip.
- Hard requirement: the pool math must hold. Every service points at pgbouncer `pool_mode=transaction` with `default_pool_size 5` and `max_db_connections 8` per database, and 27 services at a Prisma connection limit of 5 queue behind 8 server connections per database. The scoped client adds round trips, not connections. If p95 regresses under load, the fix is binding the tenant once per request in a single transaction, which holds a server connection for the request, and that is unattractive against 8 per database. The decision recorded today is per-query binding; the threshold at which that is revisited is set on the host, not guessed here.

**Done when.**
- All five first services are wired with their own test: ticket (done, 23 tests), crm with the deal room policy, knowledge, activities, notes.
- The 17 bare-client services are wired, each with the four assertions and a negative control.
- The 29 child tables have `tenantId`, backfilled from the parent, `NOT NULL` after backfill, with a test that a child row is invisible across tenants.
- All 35 raw query sites run through the scoped client or carry a declared cross-tenant reason.
- Every public surface has its token-pinned policy and test (3.9).
- A staging deploy with policies installed and the app role connecting passes the tenant smoke test's claim 1, and claim 2 reports REFUTED because isolation is now real.

### 3.13 Deploy and operations

**What it must do.** One command deploys a known commit to a known host. Preflight refuses to start when a precondition is missing. Migrations run in order and are idempotent. A health gate blocks a bad release. A tenant smoke test proves two separate claims and rolls back when either fails. The runbook records what shipped. Blueprint-service health is a release precondition. Backups and restore are tested, not assumed.

**What it must perform at.**
- Hard requirement: the smoke test proves two claims separately and prints two verdicts. Claim 1: the product works in the configuration this deploy ships. Claim 2: that same configuration has no database-level isolation, or REFUTED when isolation is present. One is not evidence for the other.
- Hard requirement: a failed smoke rolls back and the previous release keeps serving. A smoke failure must never be recorded as a known-good release.
- Hard requirement: `deploy.sh` prints on stdout that no row-level security is installed when `NEXUS_APPLY_RLS` is not 1, in words an operator can read.
- Hard requirement: the run prints host, commit, branch and image tag, at the top and in the summary.
- Hard requirement: blueprint-service is a compose healthcheck, a preflight requirement, and a health-gate refusal when down, with the failure text saying why.
- Target, unverified: a deploy from a clean host to a passing smoke in under 20 minutes, measured on the first host, then fixed.

**Done when.**
- The first real deploy runs and the runbook entry reads: claim 1 proven, claim 2 proven or refuted, on host X at commit Y, tag Z.
- The eight harness cases for the smoke script still pass after any change to it.
- The four deploy unknowns are resolved by running them, not by argument: the database bootstrap on the compose PostgreSQL version rather than 14, the `wget` healthcheck in the image, the fixture credentials in `/etc/nexus/prod.env` at 0600, and the register, login and contact paths through a live edge.
- A restore from backup is performed once and written down.

## 4. The defect list, ranked

Ranked by what breaks for a person using the product, not by how hard it is to fix. Each entry says what it breaks.

1. **Tenant isolation is off or fatal, depending on which deploy step runs.** Nothing sets the tenant. Deploy as configured and every list is empty and every save errors. Skip the policies and there is no database-level isolation at all. Breaks: either the product does not work, or the promise it makes to a customer about their data is untrue. Nothing else on this list can be trusted until this is settled, because the isolation state decides what every other test is actually testing.
2. **Login cannot work once isolation is enforced.** `auth.ts:192` and `session-auth.ts:134`, `:188` look a user up by email with no tenant. Breaks: nobody signs in. This is the highest consequence surface in the product and it has no test today.
3. **Every public token route dies once isolation is enforced.** Deal room, portal, comm tracking, booking, chatbot webhooks. Breaks: the customer-facing links, which are the part a buyer sees before they buy anything.
4. **Cadence email steps never send.** A random string is sent where a JWT is required, the call returns 401, and the step is recorded `SKIPPED` with "no email found". Breaks: the follow-up sequence a sales team relies on, silently, with a log that says the work was done.
5. **Analytics-backed reports and dashboards return empty rows and look healthy.** Breaks: every number a manager would use to decide something. A silent zero is worse than an error, because it is believed.
6. **One deal create publishes two events, and the workflow trigger has no idempotency.** Breaks: duplicate workflow runs, duplicate quote automation, phantom analytics rows. The customer sees two quote requests and one wrong number.
7. **A new deal opens blank: no timeline entry and no notification.** Breaks: the first thing anyone looks at. A record that looks empty reads as a broken product even when everything behind it works.
8. **17 services bypass tenant scoping, 29 child tables have no tenant column, 35 raw queries run outside the extension.** Breaks: the completeness of item 1. Any one of them is a hole in a guarantee that is stated as absolute.
9. **Scheduled reports only work for deals.** Breaks: the morning report most teams actually use, for every dataset except deals.
10. **Every connector except Google mail and calendar completes with zero records and no error.** Breaks: trust in the integrations screen. A person who connects Microsoft 365 is told it worked.
11. **Sharing fails open when a module has no sharing configuration.** Breaks: the expectation that a module nobody configured is private.
12. **Two quote stores, and the legacy one serves reads from a table nothing writes.** Breaks: backend correctness. It is ranked last because no quote screen reads it today; every screen in `apps/web/src/app/api/quotes/*` calls finance. It becomes a user-visible defect the moment anyone builds against the legacy read path.
13. **Three service directories that are not services.** Breaks: nothing for a user. Breaks the ability of a new engineer to know what is real, and it is the cheapest item on this list to delete.

Two things that look like defects and are not, so nobody "fixes" them: blueprint-service being a hard dependency for closing a deal (that is the design, and operations must treat blueprint health as a release precondition), and record validation rules failing open on evaluation error (`lib/write-guards.ts:37-51`), which is a deliberate choice with a governance mode that flips it closed. Both should stay, and both should be stated in the runbook.

## 5. The gap list

From the competitive analysis against Zoho CRM, Salesforce and HubSpot, read on 10 December 2026. Sizes are engineering estimates from the shape of the code, not a build plan. Each row opens with whether it can be in this deadline, and the answer is the same for all twelve.

| # | Gap | Size | What it unlocks | Before 17 December |
|---|---|---|---|---|
| 1 | Migration off Salesforce, HubSpot and Zoho | 4 to 6 weeks | The biggest switching blocker. Today only CSV. Needs object-aware importers with stage and pipeline mapping, field and permission mapping, dry run with rollback, idempotent re-run. | No |
| 2 | Object-level public API plus OAuth app model | 6 to 8 weeks | Every integration story, the marketplace, and the "will it fit my stack" question. Contacts, accounts, deals, leads, activities, tickets, report endpoints, cursor pagination, bulk, OAuth2 authorization-code with refresh, per-app scopes and rate limits, published event catalog. | No |
| 3 | Connector breadth: Microsoft Graph mail, Teams out of beta, DocuSign as a real per-tenant OAuth connector, Zapier built, ZATCA promoted from planned | 3 to 4 weeks for the first wave | Parity on the tools buyers already run. | No. Microsoft mail is the one worth starting |
| 4 | Sandbox environment | 3 to 4 weeks | Enterprise procurement checklists and safe admin change. All three competitors ship one; Nexus has a SKU. | No |
| 5 | Marketplace v1 | 8 to 12 weeks, after 2 and 4 | Ecosystem revenue and the "is there an app for X" answer. | No |
| 6 | Edition and entitlement enforcement across the product | 2 to 3 weeks | The ability to sell the Standard, Professional and Enterprise SKUs already in the price list. Two enforcement points exist, both in billing. | No |
| 7 | Web-to-lead and form capture | 1 to 2 weeks | Inbound demand without an external tool. Zoho includes form capture from Standard. | No, but it is the cheapest item here |
| 8 | SCIM provisioning and OIDC SSO | 1 to 2 weeks each | IT sign-off in larger deals. SAML only today. | No |
| 9 | Field-level encryption | 2 to 3 weeks | The compliance checkbox Zoho gates to Enterprise. | No |
| 10 | Data residency and regional deployment | 3 to 4 weeks | EU and Gulf procurement. Terraform deploys one region. | No |
| 11 | Partner relationship management | 4 to 6 weeks | Channel-led sales. Salesforce sells it from $10 per login per month. | No |
| 12 | Live chat and web engagement | 2 to 3 weeks | Inbound conversations on the website. Shared inbox, WhatsApp and ticketing exist; the widget does not. | No |

None of the twelve fits before 17 December. The seven days are not for closing a gap; they are for making what already exists true. Saying otherwise would trade a working product for a longer feature list.

Where Nexus is ahead, and must not lose it while fixing the above: CPQ and quote-to-cash in the base product, approvals with N-of-M quorum, custom modules with layouts, territories and quotas, the customer portal, commission management, Arabic and RTL, and ZATCA. Zoho gates CPQ and approvals to Professional and Enterprise, Salesforce sells Revenue Cloud from $200 per user per month, and HubSpot gates custom objects and pipeline approvals to Enterprise. None of the three publishes ZATCA clearance as a core CRM feature.

## 6. The path to Thursday 17 December

Seven days. The order matters more than the pace, because three of these steps change what the others are testing. Each step states what has to be true before the next one starts.

**Step 1, today: drain the merge queue, then re-read main.** #34 the CI gate first, so the new steps are in force for everything after it, then #29, #37, #38, #40, #41 in dependency order. Must be true: main's CI green with the new gate in force, and a recorded SHA after each batch. Everything in this section is written against main at `9b4cded`; if main moves, the file references in this document are re-checked before they are quoted again.

**Step 2, tomorrow and Saturday: finish the first five services.** crm with the deal room policy in the same commit, then knowledge, activities, notes. Must be true: each has its own isolation test with the negative control, and each write path that opens its own transaction is checked, because the ticket wiring proved that a caller-opened transaction is where this breaks.

**Step 3, Saturday: auth under isolation.** The policy on `app.auth_email`, plus the workspace list. Must be true: register, login and workspace list all pass with policies installed and the app role connecting. If this step slips, nothing else about isolation can ship, because a product nobody can log into is not a product.

**Step 4, Sunday: the public surfaces.** Deal room slug, portal token, comm tracking token, booking token, and the chatbot number table decision. Must be true: each has a token-pinned policy test in both directions, and the chatbot exclusion is written into the migration with its reason.

**Step 5, Sunday and Monday: service-to-service auth.** Either a real signed JWT for `INTERNAL_SERVICE_TOKEN` or move those calls onto the `/internal/` plus `x-service-token` path the server already trusts. Must be true: a cadence step reaches the mail stub and a report returns non-empty rows for a seeded tenant, both end to end, no mocks.

**Step 6, Monday: one event per deal create, plus the timeline and the notification.** Drop the direct publish in `createDeal`, dedupe in `trigger.consumer.ts` on event id, write the `Activity` row, add `deal.created` to the deal consumer. Must be true: one workflow execution, one analytics row with a real `deal_id`, one timeline entry, one notification, read from real consumer output.

**Step 7, Tuesday: the child tables.** `tenantId` on the 29, backfilled from the parent, `NOT NULL` after backfill, with the migration reversible. Must be true: a cross-tenant child read returns nothing, and the policies for those tables are generated and tested, not assumed.

**Step 8, Tuesday and Wednesday: the remaining services, and the per-service flip.** Wire the rest, then flip each service to `nexus_app` as its test goes green. Must be true: every service's test green, then a staging deploy with policies installed where the smoke test's claim 1 passes and claim 2 reports REFUTED.

**Step 9, Wednesday and Thursday: the host.** Provision, deploy, run the smoke on a real stack for the first time, and write the runbook entry with host, commit, tag and both verdicts. Must be true: a real deploy, a real smoke, a recorded rollback test, and the four deploy unknowns closed by running them.

**Deliberately not in it.** The marketplace. The object-level API and OAuth. Migration importers. A sandbox. Entitlement enforcement. SCIM and OIDC. Field-level encryption. Data residency. Partner relationship management. Live chat. Connector breadth beyond Microsoft mail. Unifying the quote store. Deleting the three empty service directories, unless the same commit is already open. Marketing, AI and the mobile app, which are out entirely.

Also deliberately not in it: any new feature that is not on the defect list. Seven days is enough to make the existing product true. It is not enough to make it true and bigger.

**What 17 December cannot promise.** If step 3 or step 8 does not finish, the deadline delivers a product with isolation off, and that is your decision, not a thing to be absorbed quietly on the 16th (section 7).

## 7. The decisions that are yours, not ours

> **These are yours to make, not ours.** Neither one should be settled by an agent, and neither should be quietly absorbed on the 16th.

**First: ship with database-level isolation off, or do not ship.**

As configured today there is no third option. `docker-compose.prod.yml` connects 30 database URLs as `nexus_app` and `deploy.sh:243-290` installs the policies on every deploy, and nothing sets the tenant, so that combination ships a product where every list is empty and every save fails. The two real choices are:

- **Ship with the owner role and no row-level security, and say so plainly.** Services keep the application-level tenant scoping they already have, which is today's behaviour and not a regression. Isolation is then a promise backed by application code, not by the database. This is a config change measured in minutes and it is reversible. It is what I would do, and it is what the deploy work is already built to do: `deploy.sh` prints that no isolation is installed, and the smoke test proves claim 1 and proves claim 2 as a known, stated gap.
- **Do not ship until enforcement is on.** Then 17 December is not a launch date, because the wiring is not a config change and cannot be compressed into the last two days without shipping something nobody has tested.

What you need to decide is which sentence you want to be able to say on the 17th. Both are defensible. What is not defensible is shipping as configured today and discovering it in the first demo.

**Second: the host.**

There is no host. That is why every deploy claim in this document is marked unverified, and why the smoke test has only ever run against a stub. You need to choose where this runs, and the choice carries three things with it:

- **Where.** One region today, because Terraform deploys one. A Gulf or EU region is a separate 3 to 4 week item (gap 10), so the first host decides which customers can be served at all.
- **Who holds the credentials.** The repo has no push credential in any agent's hands; the integrator holds the only one. The host's own credentials, the database owner password, and `/etc/nexus/prod.env` at 0600 need an owner who is a person.
- **Whether the first deploy is a staging host or production.** A staging host is what makes step 8's flip testable before it is real. Without one, the first time enforced isolation runs against a full stack is the first time it runs anywhere.

Two smaller decisions are ours unless you say otherwise, and are recorded here so they are visible rather than buried:

- **Auth connects through an `app.auth_email` policy, not a BYPASSRLS role.** One role for everything, a predicate as narrow as the CSAT one, and the email is the credential the user just typed.
- **The chatbot number table is excluded from the catalog-derived policy loop by design,** because the bot or phone number row is global routing data and the tenant is only known after reading it. The conversation rows that follow are bound to the resolved tenant.

## 8. How to check any claim in this document

| Claim | How to check it |
|---|---|
| The policy SQL is correct | Run `scripts/verify-tenant-isolation.sh` against a real PostgreSQL as a non-owner role |
| The ticket service is wired and proven | Same script: 23 tests, including 10 through the ticket HTTP API |
| The negative control works | Remove the wiring, re-run, and watch the create fail with `42501` and the list come back empty |
| The CSAT link is token-pinned | Drop the two CSAT policies and watch the public link 404 for both tenants |
| One deal create produces two events | Read `deals.service.ts:523` and `crm-service/src/prisma.ts:120-160`, then count `deal.created` in the topic for one create |
| The workflow trigger has no idempotency | `consumers/trigger.consumer.ts:73-99` |
| Cadence email steps never send | `cadence-service/src/queue.service.ts:22-50` against `server.ts:387-430`, then read a step row: `SKIPPED`, "no email found" |
| Dashboards return silent zeros | `lib/report-engine.ts:173-190`, then open any analytics-backed report for a seeded tenant |
| A new deal opens blank | Create one, open the timeline (`routes/timeline.routes.ts:65-82`), and check the owner's notifications |
| Blueprint down blocks closing | Stop blueprint-service, move a deal to won, read the refusal |
| The marketplace does not exist | `rg -i marketplace` over the tree: one hit, `apps/web/src/config/setup-registry.ts:176` |
| The public API covers four resource families | `docs/openapi/public-api.v1.yaml` and `public-api.routes.ts` |
| Only two connectors execute | `services/integration-service/src/services/sync.service.ts` |
| Isolation costs about 4x queries per second | Re-run the measurement: local PostgreSQL 16, Prisma pool 5, trivial select, raw against scoped, concurrency 1, 10 and 50 |
| The deploy path has never run for real | There is no host. `scripts/prod/tenant-smoke.sh` has run only against the harness in `scripts/prod/testdata` |
| What shipped on a given day | The runbook entry: host, commit, branch, image tag, claim 1 verdict, claim 2 verdict |

Where a check needs a commit, use the one the audit read: `37a3505` for the architecture findings and `7fbec75` for anything in `crm-service` routes, and note that main was at `9b4cded` when this document was written.
