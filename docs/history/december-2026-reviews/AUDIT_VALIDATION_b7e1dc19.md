# Independent validation of the 8.2/10 commercial readiness audit

- **Audited commit:** `e02af888` (PR #411)
- **Validated against:** `origin/main` at `b7e1dc19` (PR #417), 26 commits later
- **Method:** every verdict below was read from source at `b7e1dc19`. Line numbers refer to that commit. Nothing was executed against a running stack, because none exists: `Deploy to Staging` fails on main.

---

## 1. Claim-by-claim verdicts

### 1a. The 7 frontline claims (originally 7/7 PASS)

| # | Claim | Verdict | Evidence |
|---|---|---|---|
| 1 | Quick Create FAB + Cmd+K with real forms; Task defaults `ownerId` to the signed-in user | **CONFIRMED** | `quick-create-fab.tsx:147` (`ownerId = useAuthStore(s => s.userId)`), `:182` (`common = { ownerId, … }`), `:223-224` (Task create). `layout/command-palette.tsx:8,24,28-32` reuses `QuickCreateDialog`. Both are mounted (`sidebar.tsx:189`, `app-shell.tsx:93`). The hook posts to `/activities` (`hooks/use-activities.ts:127`) |
| 2 | Searchable record pickers; raw UUID inputs removed | **CONFIRMED, slightly overstated** | Pickers are used at `tasks/page.tsx:566`, `activities/page.tsx:408` and `contracts/page.tsx:231-232,285`. Search hooks are in `record-picker.tsx:68-119`. **Leftover:** `BulkActionBar.tsx:87` falls back to a free-text `placeholder="User ID"` input when owner options are empty |
| 3 | Outreach and cadence: DNC/DNE guardrails, live call timer + follow-up, atomic CAS rep-step disposition | **CONFIRMED** | `OutreachActions.tsx:50,55` disable call and email on `doNotCall`/`doNotEmail`. `LogCallModal.tsx:48` (timer), `:93,142` (follow-up). The CAS in `rep-steps.service.ts:86-94` is `updateMany` on `status:'ACTIVE', currentStep, enrolledAt`, followed by `if (!change.count) return false`. The server enforces suppression in `queue.service.ts:181,224`. **Nuance:** `EnrollInCadence.tsx` has no DNC/DNE pre-check. Suppression happens only at dispatch |
| 4 | My Day: browser timezone grouping, meetings + due steps + unread replies + tasks + inline close-date edit + Undo | **CONFIRMED** | `day-agenda.ts:18-19` (`Intl…resolvedOptions().timeZone`), `:27-31` (calendar), `:33` (CRM meetings), `:46-53` (inbox), `:70` (unread replies). `my-day.tsx:95` (tasks), `:155` (versioned close-date update), `:190-198,220` (Undo). Undo reopens the task only, not a follow-up it scheduled; the UI states this at `:219` |
| 5 | 8-section editable MEDDPICC, live duplicate warnings, inline contact edit, Kanban stage-age / stale / no-next-activity | **OVERSTATED** | The 8 sections exist, but `deal-meddic-form.tsx:16-18` admits that "form-only state … is folded into the `notes` string". Seven sub-fields are written as text suffixes and re-parsed by regex (`:96-113`): access level, expected date, next step, procurement type, champion strength, business impact and differentiators. They cannot be reported, filtered or validated server-side, and editing the notes text can corrupt them. The duplicate check is live (`crm/DuplicateWarning.tsx:36-43`). `contacts/DuplicateWarning.tsx` is dead code. Kanban cues are real (`deal-card.tsx:96,163-166`) |
| 6 | Outlook PKCE OAuth + Graph delta; Deepgram/Whisper transcription **+ summaries** | **OVERSTATED** | PKCE S256 with a verifier-bound state is real (`email-sync-service/src/routes/outlook.routes.ts:22-23,32-34`), as is per-folder delta with a resumable `deltaLink` (`outlook.provider.ts:81-92`). Deepgram and Whisper calls are real (`comm-service/src/telephony/transcription.ts:150,165`). **"Summaries" are not summaries.** `call-transcripts.tsx:14-19` runs a client-side keyword regex that picks one sentence. Also, the provider defaults to a **canned stub transcript** ("Hello, this is Nadia…") whenever `NODE_ENV !== 'production'` and no provider is set (`transcription.ts:41-47,181-182`), so staging and demo environments show fabricated call content |
| 7 | Offline field mobile: GPS, SQLite WAL queue, cached pickers, queued stage/close-date updates | **CONFIRMED, small scale** | `CaptureScreen.tsx:12` (`expo-location`), `sync/queue.ts:48-67` (`PRAGMA journal_mode = WAL` plus five tables), `records/DealEditor.tsx:5,17-27` (queued stage and date edits). Scale is about 2,400 lines in total. CI runs its vitest suite (`vitest.config.ts:18-19`) but never type-checks or builds the Expo app |

### 1b. The 5 P0/P1 wiring bugs that capped the earlier score at 8.2

| # | Bug | Verdict | Evidence |
|---|---|---|---|
| 1 | Portal attestation and rejection reason dropped at the BFF | **STILL OPEN, and worse than reported** | The UI collects `signerName`, `signerTitle`, `signedAt` and `reason` (`app/portal/[token]/quote-decision.tsx:13-16,27-38`). The BFF forwards **only** `{ version }` (`app/api/portal/[token]/route.ts:17`). Fixing the BFF alone would not help: the portal-service accept route parses only `version` (`portal-service/src/routes/portal.routes.ts:42`), `portal.accept()` has no signer parameters (`portal.service.ts:391-393`), and no service schema has a `signerTitle` field. The attestation advertised in #410 is UI-only. The rejection `reason` **is** supported by the backend (`portal.routes.ts:59-62`) and is lost only at the BFF |
| 2 | Account 360° Contracts/Tickets tabs 404 and render raw JSON | **FIXED IN #413** (`e32b81f1`) | `accounts/[id]/account-relations.tsx:21-33` now calls finance-service `/contracts` and ticket-service `/tickets` with `accountId`. Both backends filter on it (`finance-service/src/routes/contracts.routes.ts:29-44`, `ticket-service/src/services/tickets.service.ts:236`). The result renders as a proper table (`:47-69`). **Residue:** the Field History, Audit, Outbox and Duplicates tabs still dump `JSON.stringify` (`accounts/[id]/page.tsx:801-818`) |
| 3 | `/planning` split-brain between `Quota` and `QuotaPlan`; `YYYY-MM` suppresses actuals; attainment capped at 100% | **FIXED IN #413–#417, with residue** | The new `planning-service/src/services/forecast-ledger.ts` reads both models, and `Quota` wins (`:70-88`). `canonicalPeriod` accepts `YYYY-MM` (`:21-22`). CRM honours month windows (`crm-service/src/routes/forecast.routes.ts:77-82`). Attainment is uncapped Decimal math (`forecast-ledger.ts:147-148`, `forecast-hierarchy.service.ts:19`). The 100% clamp in `planning/page.tsx:232` limits only the progress-bar **width**; the label at `:229` shows the true percentage. **Residue:** `QuotaPlan` is still writable through `/quotas/plans` and GraphQL (`graphql/resolvers.ts:55-65`). For a month period it is ignored entirely (`forecast-ledger.ts:73-74`), so an admin who edits a plan can see no effect without being told why |
| 4a | Manager BI: `ForecastData` / `pipelineRisk` shapes disagree | **FIXED IN #413–#417** | One contract now runs end to end: ledger row (`forecast-ledger.ts:149-164`) → zod schema plus mapping (`reporting-service/src/lib/manager-report.ts:5-16,43-49,79-80`) → UI type (`reports/sales-report.tsx:10-26`). `reports/manager/page.tsx` is now a 6-line wrapper around `SalesReport` |
| 4b | `tasks/page.tsx` ignores `?subject=` | **MOOT** | No caller passes `subject` any more. The only deep link is the coaching link (`sales-report.tsx:68`), which uses `coach/period/name/reason`, and the page handles it (`tasks/page.tsx:140-159`) |
| 4c | `tasks/page.tsx` drops `ownerId` on save | **STILL OPEN** | The edit drawer renders an "Assigned To" select bound to `draft.ownerId` (`tasks/page.tsx:466-472`). `handleSave` (`:274-291`) sends subject, description, due date, priority and status, but **not `ownerId`**. Reassignments are silently discarded and a success toast still appears |
| 5a | Approver inbox hides `ESCALATED` requests | **FIXED IN #413** (`5409b3fd`) | `requests.service.ts:375` (`status: { in: ['PENDING','ESCALATED'] }`) now includes delegation windows (`:376-379`) |
| 5b | Escalation falls back to the literal `'ADMIN'` | **STILL OPEN** | `requests.service.ts:75-77`. With `APPROVAL_ESCALATION_FALLBACK_APPROVER` unset and the last approver equal to the requester, a step is created for `approverId: 'ADMIN'`. No user has that ID, and the inbox matches `approverId` exactly (`:376-377`), so the request becomes **invisible to everyone**. `lastApprover` is also taken from an unordered `include: { steps: true }` (`:53,74`), so it is not reliably the last step |
| 5c | Escalation event publishes a stale `currentStep` | **STILL OPEN** | It persists `currentStep: nextOrder` (`:100`) but publishes `currentStep: req.currentStep` (`:112`) |

### 1c. Other core commercial claims

| Claim | Verdict | Evidence |
|---|---|---|
| Fail-closed blueprint terminal gates | **CONFIRMED** | `crm-service/src/lib/blueprint-client.ts:161-176`: a terminal move always throws when blueprint is unavailable, and a non-terminal move fails open only on a cached "no blueprint". This is wired at `deals.service.ts:877` (update), `:1400-1420` (won) and `:1519-1524` (lost). Won and lost require a configured stage. A generic `PATCH stageId` cannot bypass it (`:47-48,863-889`) |
| Approval release gates | **CONFIRMED** | `finance-service/src/services/quote-release.ts:17-21` (approval plus expiry), `:31-37` (policy version, level, request ID and decision version must all match) |
| Duplicate active-order guard | **CONFIRMED** (stronger than claimed) | Pre-check at `commercial-records.use-case.ts:1021-1032`. There is no unique index on `SalesOrder.quoteId` (`schema.prisma`, `@@index` only), but the conversion transaction compares and sets the quote on `status + version + approval` (`:3102-3107`), so a concurrent second conversion rolls back |
| Unified probability with explicit 0% | **CONFIRMED** | Stage probability wins in CRM (`forecast-rollup.service.ts:90-98`) and reporting (`reporting-service/src/lib/crm-read/forecast-scope.ts:6`). Writes coerce the deal's probability to the stage probability (`deals.service.ts:787-791`), so event consumers (`forecast.analytics.ts:119-131`; planning `forecast-rollup.service.ts:113-114`) see the same value. **Caveat:** a rep's manual probability is silently overwritten whenever the stage carries one. Existing deals also keep a stale stored probability after an admin edits a stage's probability, while CRM and reporting read the live stage value |
| `expected_close_date` bucketing | **CONFIRMED, with a legacy hole** | CRM buckets by `expectedCloseDate` (`forecast.routes.ts:96-98`). Analytics falls back to `toStartOfMonth(occurred_at)`, the last-event month, for legacy events with no close date (`forecast.analytics.ts:90,134-139`). That is exactly the bucketing the claim says was removed |
| `deal.reopened` reversal in ClickHouse | **CONFIRMED** | `analytics-service/src/services/deal-state.ts:7-12,31,57`: version-ordered state, with reopen reopening the deal. It is published at `deals.service.ts:1361-1380` |
| VP → Manager → Rep hierarchy | **CONFIRMED** | Path: `forecast/forecast-hierarchy.tsx:116` → `api/planning/forecasts/hierarchy/route.ts` → `planning-service/src/routes/forecast-hierarchy.routes.ts:18-30` → ledger. Auth is attached server-side from the HttpOnly cookie (`apps/web/src/middleware.ts:242-262`). The rollup refuses mixed-currency sums (`forecast-hierarchy.service.ts:12-20`) |
| Pipeline analytics | **OVERSTATED** | The live backend hardcodes `dealFlow: []` and `cohort: []` (`reporting-service/src/routes/funnel.routes.ts:83-84`). Two of the four panels on `pipeline/analytics/page.tsx` are always empty in a real environment. They render only from the hardcoded dev-preview fixtures (`api/reports/pipeline/route.ts:5-45`) |

---

## 2. Remaining real bugs on `b7e1dc19`

### P0
1. **Portal quote acceptance records no signer attestation**, and the rejection reason is lost (§1b #1). The UI promises e-sign evidence. Nothing is transmitted past the BFF, and the backend has no field to store it in. For a CPQ product this is a legal and audit defect. Three layers need fixing: the BFF `route.ts:17`, the route schema `portal.routes.ts:42`, and the service plus schema `portal.service.ts:391`.

### P1
2. **Escalated approvals can dead-end on `'ADMIN'`** (`requests.service.ts:75-77`). The request becomes visible to nobody unless an environment variable is set. Fix: resolve a real admin user per tenant, or fail loudly.
3. **Escalation failures are swallowed** (`requests.service.ts:118-120`). The `BusinessRuleError('Escalation requires an independent approver')` thrown at `:78-79` is caught by a bare `catch {}`. The request stays `PENDING`, is retried on every tick, and leaves no log or metric.
4. **Stale `currentStep` on the `approval.request.escalated` event** (`:112`). Downstream notification routing gets the old step.
5. **Task reassignment is silently dropped** (`tasks/page.tsx:274-291`). The UI shows success while the data is unchanged.

### P2
6. Pipeline analytics deal-flow and cohort panels are permanently empty in production (`funnel.routes.ts:83-84`).
7. Call "summary" is a regex heuristic (`call-transcripts.tsx:14-19`). The stub transcript is on by default outside production (`transcription.ts:181`).
8. Seven MEDDPICC sub-fields are stored as regex-parsed suffixes in `notes` (`deal-meddic-form.tsx:96-113`).
9. `QuotaPlan` is still writable but ignored for month periods (`forecast-ledger.ts:73-74`; `graphql/resolvers.ts:55-65`).
10. Analytics buckets legacy deals with no close date by last-event month (`forecast.analytics.ts:137-139`).
11. Account 360° tabs show raw JSON (`accounts/[id]/page.tsx:801-818`).
12. `BulkActionBar.tsx:87` falls back to a raw "User ID" input.
13. Dead component `components/contacts/DuplicateWarning.tsx`.
14. The Expo app is never type-checked or built in CI.
15. Two BFFs default the tenant header to `'default'` (`api/planning/forecasts/hierarchy/route.ts`, `api/reports/pipeline/route.ts:66`). The services take the tenant from the JWT, so this is hygiene, not a leak.

---

## 3. Score reconciliation

### 3a. Codebase and feature readiness (same frame as the 8.2/10 audit)

| Dimension | Score | Rationale |
|---|---|---|
| Architecture | 8.0 | Outbox, compare-and-set everywhere, tenant-scoped clients in 29 services, fail-closed gates. Points off for duplicated models and services (`Quota`/`QuotaPlan`, two `forecast-rollup.service.ts`) and for MEDDPICC structure kept in free text |
| Stability | 7.0 | 75 of 76 checks green. Concurrency is handled carefully. But the code has never run on a host, escalation errors are swallowed, and staging deploy is red |
| Business logic | 8.0 | Blueprint, release, conversion and commission segregation of duties are genuinely strong. The approval escalation dead-end and silent probability overwrite hold it back |
| System functionality | 7.0 | Portal attestation is UI-only, pipeline analytics is half empty, "summaries" are a regex, task reassignment is lost |
| Ease of use | 7.5 | Cmd+K, pickers and My Day are excellent. Silent save failures and raw-JSON tabs undercut trust |
| Expected business outcome | 6.5 | No deployed tenant and no pilot data. Outcome is inferred, not observed |
| Sales process validity | 8.0 | Forecast hierarchy and close discipline are credible. MEDDPICC cannot be reported, and approval escalation can stall |
| **Overall** | **7.4 / 10** | Unweighted mean |

**How this compares with 8.2:**
- **Too generous when it was written.** Re-scored on the same rubric at `e02af888`, with bugs #2, #3, #4a and #5a still open, I land at about **6.9**. The sub-scores of 8.7 (functionality) and 8.9 (sales process) did not survive the source: "summaries", MEDDPICC persistence and pipeline analytics were taken at face value.
- **Too harsh in one place.** The duplicate-order guard is protected by a database compare-and-set, not just a pre-check.
- **Outdated now.** #413–#417 fixed 3½ of the 5 headline bugs: Account 360°, the planning split-brain, manager BI shapes, and the escalated-inbox filter. The current state is therefore better than the audited commit, but still **below** the 8.2 it was given.

### 3b. Mapping to the 1.8/5 deployed-SaaS maturity score

The two numbers measure different things and do not conflict:

- **7.4/10 answers:** "Is the code for the sales loop correct and usable, if it were deployed?" It covers roughly two of the 14 dimensions in `GAP_ANALYSIS_BEST_SAAS_CRM_2026-12-21.md`: Core sales loop and CPQ/finance.
- **1.8/5 answers:** "How close is Nexus, as an operating SaaS across the whole category, to Salesforce or HubSpot?"

Converting directly, 7.4/10 is about 3.7/5 on those two dimensions. I scored them **3/5** because of a deliberate cap: nothing earns above 3 until it has served a real tenant. The other twelve dimensions pull the average down:
- Production operation: 0.5
- AI: 1
- Marketing: 1
- Mobile: 1
- Integrations: 1.5
- Security and compliance: 1.5
- Migration: 1.5
- Packaging: 1.5

**How the score moves:**
- Fixing the five P0/P1 items above raises feature readiness to about 8.0/10.
- That moves the deployed-SaaS score by **zero**. The single largest lever on 1.8/5 is getting `Deploy to Staging` green and running the `docs/SALES_PILOT.md` pilot on a real host. That alone lifts the cap and takes dimensions 2–3 to 4, and overall to about 2.1.
