# CRM reconciliation, 17 December 2026

The release baseline was `b2162e45`. The earlier integrated review in `1f5bf33f` covered all 300 paths from `417e20d8` and `472b7c65`. Three-way comparison found 289 divergent paths, including 50 conflicts. We retained 29 of the divergent paths in full at their release versions and reconciled the others. The release acceptance [tracker](Nexus-Phases-10-15.csv) remains the source for open product and operational work.

## What changed

- The sidebar, searchable module directory, record tabs, sales dashboard and deal register return. The dashboard links to the existing executive view. Custom modules, permission checks and server-side aggregates remain available.
- Workspace setup uses Auth storage, including a one-time import of valid legacy progress by an authorized manager. Personal activation still uses the verified user profile. An importer can mark the import step without gaining workspace administration rights.
- Inbox and Forecast work after a hard reload using the HttpOnly session. Portal sign-in uses single-use invitations. Public quote URLs retain the strict token format. WhatsApp keeps its consent, template and delivery checks.
- Deal handoffs and activity follow-ups preserve ownership and retry checks. Sales snapshot totals use decimal arithmetic. Existing phone normalization, exchange-rate validation, submission locks and live report filters remain in place.
- Customer decisions carry a quote version. A pending receipt can be retried and a changed quote cannot be silently overwritten. The order action follows the server permission response. An invalid schedule no longer crashes the quote.
- The existing CRM import engine, duplicate preview, workflow versioning, settings permissions, invoice balance rules and payment calculations take precedence over older versions.

## Recovery decisions

The legacy work on encryption, re-encryption and analytics rebuilds is already represented in the release. Earlier day branches were integrated through the mainline changes. Replaying those commits would replace subsequent fixes.

The older stash contained 194 modified files. Of those, 189 file versions were already present in the release history. The [historical design and audit folder](history/crm-review/) preserves six earlier documents. Deployment hosts have been removed. The approval configuration example includes the optional approver and escalation settings. We retained the current workspace and build settings. The obsolete tooling edits included an ESLint downgrade, disabled dependency builds, different cache inputs and aliases for maintenance scripts with undeclared root dependencies.

The original local files and stash remain available. Machine-specific browser captures, temporary design server state, local screenshots, empty secret placeholders and diagnostic logs are excluded.

## Operator tools

- `node scripts/reconcile-deal-outcomes.mjs --tenant TENANT_ID` previews one workspace. Add `--apply` only after reviewing the preview. The write uses a scoped database transaction with version checks. Conflicting terminal decisions need manual review. This repair does not replay events.
- `bash scripts/deploy-ratelimit.sh` prints the proposed service batches. It only considers running services configured with a rate limit. The optional `--apply` mode can recreate containers. Its checks used simulated Compose responses. No rollout was performed.

## Verification scope

The Next.js production build generated 279 pages. Both Chromium suites ran against that build with local API fixtures. All 18 CRM journeys and all five release journeys passed. To repeat, build the web app, then run `node scripts/crm-journeys.mjs` and `node e2e/release-journeys.mjs` from `apps/web`.

The full web run passed 431 tests in 76 files. The seven-test settlement suite also passed after adding a malformed-schedule regression. The cross-service run passed 139 tests. These runs overlap.

Both core sales journeys passed with isolated PostgreSQL databases and an in-process broker. Further database runs covered setup concurrency, import retries, sales snapshots, forecast adjustments, delivery receipts, settlement, ticket routing, CSAT, workflow rollback, tenant boundaries and transactional outbox behavior. The Planning HTTP suite used a temporary local service with a signed test identity.

These results do not cover delivery to live providers, a production broker or a deployment. The developer preview still uses synthetic report rows. Use live CRM data to validate production report filters.
