# Nexus CRM Heavy Production-Readiness Regression

> Historical review. Findings, scores and design directions refer to an earlier build. Use the current acceptance tracker for release decisions.

**Date:** 19 July 2026
**Target** [host omitted]
**Mode:** Authenticated, non-destructive Playwright regression
**Verdict:** **NO-GO**

## Executive result

The new build contains real improvements. The prior missing-JavaScript-chunk failures were not reproduced, repeated clean-cookie logins succeeded in the dedicated authentication run, several operational pages now render, and sampled mobile layout/accessibility behavior improved.

The product is still not commercially releasable. Core business APIs return widespread and intermittent HTTP 500 responses under modest sequential navigation. The lead-to-forecast and quote-to-cash journeys remain broken, RBAC/field security/MFA are not operational, analytics endpoints fail, and the UI frequently represents unavailable data as empty or zero values.

## Test intensity

- 10 clean-cookie authentication repetitions in the dedicated login test
- More than 55 authenticated routes visited
- Three repeated rounds over 10 administration/security pages
- Sales, CPQ, customer, finance, analytics, workflow, support, administration, mobile, RTL, accessibility, security-header, and session-cookie checks
- Network responses, browser console errors, loading/empty/error states, route behavior, and cross-page degradation recorded

No accounts, keys, external messages, integrations, password changes, destructive actions, or irreversible privacy actions were performed.

## Improvement matrix

| Area | Previous result | Current result | Status |
|---|---|---|---|
| Login transport | Intermittent 500/502 | Dedicated run: 10/10 successful, ~3.6–3.8 seconds | Improved |
| Next.js chunks | Reports/Analytics chunk failures and blank pages | Chunk failures not reproduced; page shells render | Fixed in this run |
| Approvals | Repeated 500 notices | Page rendered full governance content | Improved |
| Workflows | Repeated 500 notices | Existing active workflow rendered | Improved |
| Quotes/RFQs | Basic shell | 19 quotes and converted RFQs rendered in one sweep | Improved, but inconsistent with separate quote API failures |
| Contacts/Accounts | Basic/empty | Sampled loads completed without captured errors | Improved |
| Tasks/Calendar | Basic | Lists/calendar rendered | Improved |
| Campaigns/Cadences | Loading states | Honest empty states rendered | Improved |
| Mobile layout | Not deeply tested | 390×844 had no horizontal overflow; off-canvas and bottom navigation present | Pass, sampled |
| Basic accessibility | Not deeply tested | Sampled controls named; no duplicate IDs | Pass, sampled |

## P0 release blockers

### 1. Broad service failure under ordinary navigation

A single sequential route sweep generated HTTP 500 responses across:

- Leads, deals, saved views, pipelines
- Notes and document storage
- Products, kits, vendors
- Invoices, contracts, orders, commissions, incentives
- Reports, reporting workspace, funnel, win/loss, competitors, leaderboard
- Roles, permission matrix, field permissions
- Mail accounts and AI models
- Notifications and saved searches across most pages

Three repeated rounds through only ten admin pages caused endpoints to alternate between 200 and 500. This is not a load test; degradation under roughly 30 page views demonstrates inadequate baseline reliability or dependency management.

### 2. Lead-to-forecast journey is broken

- Leads endpoint returned 500 and the UI reported “Failed to load leads.”
- Deals, saved views, users, and pipeline endpoints returned 500.
- Pipeline configuration returned 500.
- Forecast crashed with: `Cannot read properties of undefined (reading map)` when forecast dependencies failed.

The primary CRM revenue journey cannot be completed.

### 3. Quote-to-cash remains unreliable

Although Quotes and RFQs rendered seeded data in one sweep, the focused journey pass captured finance quote failures and failed account/contact prerequisites. Orders displayed “Could not load orders,” while invoice and order APIs returned 500. A successful list rendering in one session does not offset intermittent failure.

### 4. Identity, RBAC, field security, and MFA are not operational

- Users page did not show the user inventory needed to validate two superadmins and 100 users.
- Roles remained stuck/loading or returned 500.
- Permission matrix returned 500.
- Field permissions changed from the prior 400 failure to 500 and displayed “No roles available.”
- The UI’s fallback states that all fields are readable/writable, which is unsafe when policy loading fails.
- MFA status remained loading/failed, and superadmin login was not challenged for MFA.

Commercial multi-user or multi-tenant launch must be blocked until authorization is tested through direct API allow/deny assertions.

### 5. Reporting and analytics are available only as shells

The chunk deployment problem improved, but underlying business endpoints still returned 500:

- `/api/reports/performance`
- `/api/reporting/reports`
- `/api/analytics/funnel`
- `/api/crm/analytics/win-loss`
- `/api/crm/analytics/competitors`
- `/api/crm/analytics/leaderboard`

Page documents returning 200 conceal failed data APIs. These routes must not be counted as passed.

Two fresh sessions also produced contradictory business results:

- Funnel: 15 deals and 2 won
- Win/Loss: 0 deals and 0 won
- Main Analytics: zero values and zero transactions
- Forecast views disagreed at approximately $1.773M/$636.5K versus $4.053M/$1.7448M
- Win rate displayed `0.2500%`, which likely formats a 0.25 ratio as 0.25% instead of 25%
- An authenticated administrator was told “Sign in to view team rollup”

These are commercial data-integrity blockers even when the endpoints happen to return 200.

## P1 findings

### Intermittent dashboard truth

One dashboard load displayed seeded values including a $462,000 opportunity and 15 active deals. A later load reported partial failure and displayed zeros. Unavailable data must never silently become a valid-looking zero.

Required: widget-level unavailable state, data freshness, correlation ID, retry, and metric reconciliation.

### Cross-application toast flooding

Shared notification and saved-search APIs fail repeatedly, producing duplicate `Request failed (500) / An unexpected error occurred` toasts. One dashboard load contained more than 20 error-text occurrences.

Required: deduplicate by incident/request, isolate optional shell features from business screens, and show one actionable summary.

### Global search is broken

Searching for “Larkspur” requested `/api/search?q=Larkspur&limit=10`, which returned 404.

### Tickets and activities are unreliable

The focused journey pass captured ticket and activity endpoint failures, including blank ticket skeleton rows. These conflict with isolated pages that appeared to render, confirming intermittent behavior.

### Incomplete tenant journey

Every clean login still lands the superadmin on onboarding with 0/4 steps complete. The account is not a controlled, fully provisioned UAT tenant, and the skip action is visually understated.

### Identity presentation

The UI still greets the administrator using the raw internal ID `cmrm3k9ka00045yws24lu87zj`.

### Arabic is direction-only

Arabic mode changes `lang` and `dir=rtl`, but navigation, dashboard, and setup content remain English. This is not Arabic localization.

### Task creation UX

Task creation expects a pasted raw record ID, and hidden native validation prevents submission without a clear domain-level explanation.

### Misleading integration state

Calendar reports “Google Calendar Connected” while also showing “Last synced: Never.” Connection, authorization, and sync-health states need separate, verified labels.

### Invalid dates in incentives

Every sampled incentive badge displayed `Invalid Date`, indicating an API/UI date-contract or parsing defect.

## Security regression

Positive:

- HSTS, CSP, SAMEORIGIN framing, nosniff, strict-origin referrer policy
- Restrictive camera/microphone/geolocation policy
- No-store cache
- Primary `nexus_token` cookie is HttpOnly, Secure, and SameSite Strict

Remaining concerns:

- CSP still permits inline scripts/styles
- `nexus_session` and `nexus_onboarding_seen` were observed as JavaScript-readable and not Secure
- Superadmin MFA is not enforced and MFA status fails to load
- RBAC and field security cannot be proven
- System/session storage contains authentication-related state; verify that no bearer token or sensitive authorization material is exposed to script

## Fixed vs. still failing summary

### Credible improvements

- Atomic asset/chunk behavior appears improved
- Login success improved in the controlled repeated test
- Approvals and workflow screens improved
- Several customer/operations/support screens now provide real or honest empty states
- Mobile overflow and sampled accessible naming passed

### Still failing

- Service stability and intermittent 500s
- Leads, deals, pipeline, forecast
- Orders and invoices
- Reporting and analytics data
- Users, roles, permission matrix, field permissions
- MFA
- Global search
- Notifications/saved-search shared shell
- Mail accounts and AI models
- Consistent dashboard truth
- Complete onboarding/UAT provisioning

## Required next engineering action

Freeze feature additions and fix the shared failure mode first. The broad, correlated 500 pattern suggests a common dependency, gateway/BFF contract, tenant-context propagation, connection-pool, token/session, or deployment/configuration issue rather than dozens of unrelated UI defects.

For every failing response, log and return a correlation ID, then group failures by:

1. upstream service,
2. tenant and authenticated subject,
3. release version/pod,
4. database/queue/cache dependency,
5. timeout or exception class,
6. connection-pool and resource saturation,
7. request concurrency and session lifetime.

After correction, run the exact same route matrix continuously for at least one hour and require zero unexplained 5xx responses before deeper functional acceptance.

## Go-live decision

**NO-GO remains.** The build improved at the asset/shell layer, but the business-service and security-control layers are still unstable. Production approval requires:

- zero 5xx across critical journeys during repeated and soak runs,
- complete lead-to-cash execution,
- working users/RBAC/field security with 102 controlled identities,
- enforced MFA for privileged roles,
- reconciled analytics,
- stable background engines and audit evidence,
- tested tenant isolation, backup/restore, and incident rollback.
