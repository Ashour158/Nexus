# Workflow and low-code engine

This document describes how a rule is authored, evaluated, executed and audited in
`services/workflow-service` and `services/approval-service`. It covers what is
enforced at execution time, the safety limits, the data written for each run, and
the admin builder that non-developers use.

The engine had a Kafka consumer, a graph executor, action nodes, dry-run simulation
and versioning before this work. This document describes those pieces plus the
additions: scheduled rules, run logs, rule validation and description, the builder
page, and the approval-integrity fixes.

## 1. The shape of a rule

An `AutomationRule` row is one rule. The fields that matter:

| Field | Meaning |
| --- | --- |
| `module` | The record type the rule watches (`deal`, `lead`, `contact`, ...). |
| `triggerType` | `record_action`, `field_update`, `date_time`, `scheduled`, or `schedule`. |
| `triggerEvent` | The domain event for `record_action` / `field_update`, e.g. `deal.stage_changed`. |
| `triggerConfig` | Type-specific settings: field-update from/to, date triggers, delay, or the cron schedule. |
| `conditions` | A list of `{ field, operator, value }`. All must hold (AND). No nesting, by design. |
| `actions` | A list of `{ type, config }` executed in order. |
| `isActive` | Paused rules are never fired by the consumer or the scheduler. |
| `nextRunAt` | Set for `schedule` rules; the next instant the scheduler may fire. |

A rule is declarative data. There is no expression language and no user-supplied
code anywhere in the path: conditions are field/operator/value triples compared by
a fixed evaluator, and actions dispatch to a fixed set of node handlers. That is
what keeps a rule from being able to run arbitrary code.

## 2. Triggers

**`record_action` and `field_update`** are event-driven. The consumer
(`src/consumers/automation.consumer.ts`) subscribes to the domain topics listed in
`docs/EVENTS.md`, filters active rules by `module` and `triggerEvent`, and calls
`handleEvent`. A `field_update` rule additionally requires the configured field to
move from/to the configured values (`matchesFieldUpdate`).

**`date_time`** rules are armed from a date field on the record
(`scheduleDateTriggers`), and fire relative to it, e.g. 3 days before
`Deal.expectedCloseDate`.

**`scheduled`** rules queue follow-up actions a fixed delay after the trigger
event (`enqueueDelayedActions`).

**`schedule`** rules need no record at all. They carry a 5-field cron expression
and a timezone in `triggerConfig.schedule`, and are fired by the rule scheduler.

### Cron semantics (`src/engine/cron.ts`)

- Exactly five fields: minute, hour, day-of-month, month, day-of-week.
- Lists, ranges and steps are supported (`0,30 9-17 * * 1-5`, `*/15 * * * *`).
- `@daily`-style macros, six-field (seconds) expressions, and the `L`, `W`, `#`
  extensions are rejected with a readable error rather than silently misread.
- Timezones are IANA names. Wall-clock times are resolved in that zone, so a
  `0 9 * * 1-5` rule in `Africa/Cairo` fires at 09:00 Cairo time across DST changes.
- DST gap: a time that does not exist fires just after the jump instead of being
  skipped for a day. DST fall-back: a repeated hour does not fire twice.
- An expression that can never fire (e.g. `0 0 31 2 *`) is refused at save time
  instead of being stored as a rule that silently never runs.

### How a scheduled firing is claimed

`runScheduleTick` (`src/services/rule-scheduler.ts`) runs every
`WORKFLOW_RULE_SCHEDULE_TICK_MS` (default 60s). For each due rule it:

1. computes the next occurrence after the stored `nextRunAt`;
2. claims the occurrence with a conditional `updateMany` that requires
   `nextRunAt` to still equal the value it read, so two replicas cannot both fire
   the same occurrence;
3. executes the rule and records a run.

If the claim loses the race the rule is skipped, not duplicated. A failure in one
rule does not stop the tick for the others.

## 3. Conditions

`evaluateConditions` supports: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`,
`not_contains`, `in`, `not_in`, `exists`, `is_empty`, `starts_with`.

Rules of the evaluator:

- A malformed condition (missing `field` or `operator`) is treated as **not
  matching**, so a bad row cannot cause a rule to fire on everything.
- Comparisons are typed: numeric strings compare as numbers, dates compare as
  timestamps, everything else compares as strings.
- Scheduled rules may not carry conditions; there is no record to evaluate them
  against, and the builder refuses to save one. `validateScheduledRule` enforces
  this at the API as well.

## 4. Actions

| Action type | Effect | Permission required |
| --- | --- | --- |
| `SEND_NOTIFICATION`, `NOTIFY` | In-app notification to a user | `notifications:update` |
| `CREATE_TASK` | Task on the record | `activities:create` |
| `CREATE_ACTIVITY` | Logged activity | `activities:create` |
| `EMAIL`, `SEND_EMAIL` | Outbound email, recorded as an activity | `activities:create` |
| `WEBHOOK` | Outbound HTTP call | `integrations:manage` |
| `UPDATE_FIELD`, `SET_FIELD` | Write a field on the record | `<module>:update` |
| `ASSIGN` | Assign the record | `<module>:assign` (falls back to `:update`) |
| `APPROVAL_REQUEST` | Open an approval | `settings:update` |

Unknown action types are refused. There is no fall-through path that allows an
action because nobody mapped it.

## 5. What is enforced on every execution

A rule is authored once and then fires for every matching record, long after the
author clicked Save. The boundaries therefore hold per execution, not per request.

### Tenant boundary

Every execution context carries `tenantId`, and `assertSameTenant` runs before each
effect. A rule cannot read or write outside the tenant that owns it, whatever the
payload claims.

### Role boundary (`src/engine/authorization.ts`)

Each action type maps to the same permission the owning service's own route
requires, so a rule can never become a way to do something its author could not do
directly.

- Deny by default: an unmapped action type is refused.
- `:own`-scoped grants are **not** enough for a record write. A rule is not scoped
  to a single record it can prove ownership of, so only tenant-wide grants pass.
- The actor is either `service` (the platform firing a scheduled or event rule
  inside its tenant) or `user` (a manual or test run, where the user's own
  permissions apply). The log states which, so the decision is never ambiguous.

### Loop guard

A rule that writes a field can trigger itself. Two independent brakes:

- **Causation depth.** Every produced event carries a cause-chain depth. Past
  `AUTOMATION_MAX_CAUSATION_DEPTH` (default 5) the rule is refused and the skip is
  written to the run log with the reason.
- **Per-tenant rate cap.** `AUTOMATION_TENANT_RATE_MAX` executions per
  `AUTOMATION_TENANT_RATE_WINDOW_MS` (default 500 per 60s) per instance. Over the
  cap, executions are skipped and logged rather than queued.

The graph executor keeps its own `CYCLE_LIMIT` of 100 node visits for a single
workflow run.

### Failure handling

- Node-level retries and timeouts are unchanged (`withResilience`).
- A **transient** failure (5xx, 429, network, timeout, unexpected error) is
  propagated out of the consumer so the Kafka retry and DLQ machinery keeps the
  event for replay. It is also recorded on the run row.
- A **permanent** failure (4xx, unsupported action, bad config) is recorded on the
  run row and dropped. A retry could never succeed, so it is not DLQ'd.
- The approval-request node now **throws** on failure. It previously returned a
  `FAILED` output that let the run finish as if the approval had been opened.

## 6. Every execution leaves a log

`RunLogEntry` (`src/services/run-log.ts`) is one line of a run, written as the run
progresses:

- per-run sequence number, level, phase (`trigger`, `condition`, `action`, `finish`,
  `error`), message, and a structured detail object;
- values whose key looks like a secret (`password`, `token`, `authorization`,
  `secret`, `apiKey`, `cookie`) are redacted before the row is written;
- long strings are clipped and oversized payloads truncated, so one rule cannot
  write a megabyte into the table;
- writes are best-effort: a logging failure never fails the business action.

Run kinds: `workflow_execution`, `automation_rule_run`, `scheduled_action`,
`escalation`, `approval_request`.

Reading a log:

- `GET /api/v1/runs/:kind/:id/log` returns JSON entries, or the readable rendering
  (`renderRunLogText`) with `?format=text`, which is what the builder shows.
- `GET /api/v1/automation-rules/:id/runs/:runId/log` does the same for one rule run.
- `GET /api/v1/runs/recent` lists recent runs in the caller's tenant.

Every read is tenant-scoped: `loadRunContext` resolves the run through the rule or
workflow it belongs to and refuses a run from another tenant.

A text log reads like this:

```
run run_1  rule rule_1  tenant t_acme  kind automation_rule_run
status SUCCESS  started 2026-12-10T07:00:00.000Z  finished 2026-12-10T07:00:01.204Z

#1 07:00:00.000 trigger   event deal.stage_changed for deal d_123 (causation depth 0)
#2 07:00:00.004 condition amount gt 25000 -> true
#3 07:00:00.005 action[0]:SEND_NOTIFICATION  sent to u_1
#4 07:00:01.204 finish    SUCCESS  1 action ran, 0 skipped
```

## 7. The builder

`GET /builder` serves a single self-contained HTML page (`src/builder/page.ts`) from
the workflow service. It is not part of the frontend app shell: it is an admin tool
that lives with the engine, needs no build step, and talks to the API on the same
origin.

What makes it usable by a non-developer:

- Every picker is filled from the engine's own catalog
  (`GET /automation-rules/builder-meta`), so the page cannot offer a module, event,
  operator or action type the engine would reject.
- Action types and operators are shown in plain language ("Send a notification",
  "is greater than"); config fields are labelled and carry example placeholders.
- The draft is described back in a sentence as it is typed
  (`POST /automation-rules/describe`).
- Problems are listed in plain language against the field they belong to
  (`POST /automation-rules/validate`) before Save is allowed.
- A schedule shows the next real fire times
  (`POST /automation-rules/preview-schedule`).
- A dry run shows what would happen with no side effects (`POST /:id/test`).
- Each run in the runs table has a **Read log** button that renders its log.

Security posture: no inline event handlers, no third-party assets, and the route
sets a strict CSP (`default-src 'none'`, `connect-src 'self'`,
`frame-ancestors 'none'`). The page takes an access token in its header field and
stores it in `localStorage`; it holds no credential of its own.

## 8. Approval flow

`services/approval-service` gained two integrity rules and a readable timeline.

- **Self-approval is refused.** `approve()` and `reject()` return 403 when the
  approver is the requester. The previous behaviour allowed a requester to approve
  their own request.
- **An unresolved approver is refused at creation.** `createRequest` no longer
  falls back to `requestedBy` when no step approver can be resolved; it returns a
  `BusinessRuleError` naming the step. Tenants mid-migration can set
  `APPROVAL_ALLOW_UNRESOLVED_APPROVER=true` to keep the old behaviour for a while;
  the fallback is then explicit in configuration rather than accidental.
- **`GET /api/v1/approval/requests/:id/timeline`** returns the request, its steps,
  and the decision history in order, as JSON or as readable text. This is what
  someone reads when they ask who sat on this and for how long.

## 9. API surface added

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/v1/automation-rules/builder-meta` | Catalog for the builder. |
| POST | `/api/v1/automation-rules/validate` | Field-level issues for a draft. |
| POST | `/api/v1/automation-rules/describe` | The draft as a sentence. |
| POST | `/api/v1/automation-rules/preview-schedule` | Next fire times for a cron + timezone. |
| GET | `/api/v1/automation-rules/:id/runs/:runId/log` | One run's log (json or text). |
| GET | `/api/v1/runs/:kind/:id/log` | Any run's log by kind. |
| GET | `/api/v1/runs/recent` | Recent runs in the tenant. |
| GET | `/builder` | The admin builder page. |
| GET | `/api/v1/approval/requests/:id/timeline` | Approval history (json or text). |

`POST` and `PATCH /api/v1/automation-rules` now accept `triggerType: "schedule"`
with `triggerConfig.schedule = { cron, timezone }`, and no longer require a
`triggerEvent` for that type.

## 10. Data model

One migration,
`services/workflow-service/prisma/migrations/20261210120000_run_log_and_rule_schedules`:

- new table `RunLogEntry` (run kind, run id, tenant, sequence, level, phase,
  message, detail, timestamp) with indexes on `(runKind, runId, seq)` and
  `(tenantId, createdAt)`;
- `AutomationRule.nextRunAt` plus an index, for the scheduler's due-rule query;
- `AutomationRuleRun.triggerKind` defaulting to `event`.

No other service's schema changed.

## 11. Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `AUTOMATION_MAX_CAUSATION_DEPTH` | `5` | Cause-chain depth at which a rule is refused. |
| `AUTOMATION_TENANT_RATE_MAX` | `500` | Executions per tenant per window. |
| `AUTOMATION_TENANT_RATE_WINDOW_MS` | `60000` | Rate-limit window. |
| `WORKFLOW_RULE_SCHEDULE_TICK_MS` | `60000` | How often due scheduled rules are checked. |
| `APPROVAL_ALLOW_UNRESOLVED_APPROVER` | unset | Temporary escape hatch for the approver guard. |

## 12. Tests

Both suites are dependency-free: unit and route tests with in-memory Prisma fakes,
no database and no broker.

- `services/workflow-service`: 148 tests in 13 files, including cron parsing and
  DST behaviour, authorization, run logs, schedule validation and claiming, rule
  description, rule execution, and the builder and log routes.
- `services/approval-service`: 15 tests in 2 files, covering the self-approval
  guard, the unresolved-approver guard, and the timeline rendering.

Run them with:

```bash
pnpm --filter @nexus/workflow-service test
pnpm --filter @nexus/approval-service test
```

## 13. Limits worth knowing

- The rate limiter is per process instance, not shared. It is a coarse cap against
  runaway fan-out, not a precise quota.
- Conditions are a flat AND list. There is no OR, no grouping, and no cross-object
  reference; anything more complex belongs in a workflow graph, not a rule.
- Scheduled rules fire at most once per occurrence per tick window; a rule whose
  next occurrence is more than one tick in the past fires once, not once per missed
  occurrence.
- The builder is a single page with a token field. There is no per-user session, no
  saved drafts, and no undo; it is an admin tool, not a product surface.
- The engine never executes user-supplied code, so there is no sandbox to escape
  and no expression injection surface. That is a deliberate constraint on what
  rules can express.
