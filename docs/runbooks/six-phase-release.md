# Commercial release qualification

This is a review candidate. Keep NEXUS_EXTERNAL_PROVIDERS_ENABLED=false and use synthetic workspaces until the release and operating checks below are signed off. Provider credentials, production changes and customer enrollment are outside the change.

## Deployment sequence

1. Freeze the candidate SHA. Regenerate Prisma clients. Save the prior image list, a database snapshot, the matching key versions and the rollback owner. Verify restoration into isolation before migrating.
2. Inspect billing data for duplicate provider subscription and invoice IDs, financial subscription links and completed Stripe intents. Resolve collisions using the payment journal. Never delete a receipt to make a migration pass.
3. Reserve an exclusive lock window for the finance amount scale migration. Apply migrations from auth, planning, metadata, data, approval, comm, billing, finance, portal and ticket in each service's migration order. Use the existing release tooling to reapply tenant isolation and verify all grants before starting new workers. Check that the application role cannot change or delete a posted credit.
4. Verify the declared service URLs in Compose. Existing approved quotes without a document binding require recalculation and approval before release. Render new document versions. Check sharing grants for customers and partners. A pending-customer ticket pauses the SLA. On hold continues to count.
5. Run cold start and the disposable deploy drill using images built for this SHA. Verify the staging receipt and per-service image IDs. A disabled sequence poller needs explicit disabled policy and a matching startup line. Unknown, contradictory and failed starts block release.
6. On failure, pause producers and consumers, preserve receipts, check database compatibility with the previous images and use the recorded rollback. Restore into isolation and reconcile intervening writes before redirecting traffic. Never run old images against incompatible migrations or replay unconfirmed financial effects blindly.

## Six exit checks

| Phase | Release owner | Required evidence |
| --- | --- | --- |
| 0 | Reliability and QA | Clean volumes, migrated roles, service health, two isolated logins, restored tenant counts and field readability, measured recovery against agreed objectives, rollback rehearsal. |
| 1 | Sales operations | Compare manager and rep quota, actual, override and freeze in a two-rep month. Exercise missing FX, reopened deals, unavailable actuals, zero and 145 percent. Record source time and base currency. |
| 2 | Sales engagement | Confirm the late task on page two, consent before dispatch, 100 contact signals with delayed and repeated events, and consumer replay after a broker outage. No provider sends. |
| 3 | Sales enablement | Two observed role-based rounds with synthetic data, one currency and manual outreach. Measure lead creation under 45 seconds, call plus next task under 60 seconds, 90 percent unaided completion, no critical record errors. Browser automation cannot establish operator independence. |
| 4 | Deal desk and finance | Reconcile approved revision, negotiated line, fulfillment, invoice, credit, reversal, subscription and settlement. Obtain independent review of the journal. Keep unsupported currencies and external documents blocked. |
| 5 | Platform owners | Exercise import reservations, selected exports, access revocation, custom record visibility, ticket clocks and offline conflicts. Record device, release, owner, replay behavior and rollback separately for each enabled capability. |

## Boundaries

- Keep AI_TASK_PRIORITY_ENABLED off until a reviewer verifies CRM_SERVICE_URL, approval separation, versioned writes, undo and ambiguous write recovery. Only the overdue task priority action supports this path.
- Keep additional currencies disabled by default. For a tested one-off internal ledger, align NEXUS_FINANCE_LEDGER_CURRENCIES with NEXT_PUBLIC_NEXUS_FINANCE_LEDGER_CURRENCIES at web build time. Do not enable those currencies for contracts, subscriptions or provider settlement.
- Validate WEB_APP_URL for protected report links, check permissions again on download and verify both Google redirect URLs before configuring mail or calendar. Leave provider flags off until the operator has verified each evidence reference.
- Set CRM_FIRST_TOUCH_MINUTES only when sales operations has agreed on a deadline. Verify assignment fallback and capacity under the intended schedule.
- The workflow retry path covers eligible notification intents. Investigate unknown mutation outcomes before any manual replay.
- Activity priority, activity archive and contact, account, lead and deal edits can enforce If-Match with the quoted ISO updatedAt. Resolve stale edits by refreshing. Review and retry only known locked rows after unlocking.
- Mobile retains up to 500 assigned contacts, 500 accounts and 500 open deals per workspace and user for 24 hours. Refresh before departure. Test conflicting edits and sign-out on devices.
- Custom rollups respect viewer visibility. Mixed currencies are unavailable without conversion. Test large child sets separately. Custom report detail and scheduled report distribution have separate limits.
- No production approval follows from a prior main build, a draft PR or a passing synthetic test.

## Recover delayed events

1. Monitor the relay per source database. A pending age over five minutes for one minute warns. A pending age over thirty minutes for one minute escalates. A missing scrape is a monitoring incident. Check worker logs, failed messages and consumer group lag as well as the age of pending rows.
2. Keep external delivery disabled. Record the affected tenants, source IDs, event IDs, current offsets and last known delivery receipts. Restore broker connectivity first. Let the relay drain pending work before retrying any failed message.
3. Compare each source event with the destination receipt. A sent outbox row only confirms handoff to Kafka. Inspect the failure reason before replaying a dead letter. Never reset the generic notification group to the beginning. The separate reminder-state group replays only versioned schedule updates and preserves cancellation tombstones.
4. Reconcile record versions, check that each expected internal effect occurred once, and verify that quiet hours, revocations and opt-outs still hold. Escalate any unknown financial or delivery outcome for manual reconciliation. Retain the evidence and only then resume permitted traffic.

## Operating limits

- Set CRM_FIRST_TOUCH_MINUTES to an integer from 1 through 525600 for a first-contact deadline measured from lead creation. Unset leaves the deadline unconfigured. Native assignment reserves available capacity in the same transaction as the owner and decision history.
- Set WEB_APP_URL to the externally reachable authenticated dashboard origin for scheduled downloads. Production Compose derives it from DOMAIN when available. Permission checks still apply at download.
- The tenant-binding register names functional engineering owners. Confirm the individual on-call contacts for analytics, audit, messaging and realtime before rollout. The exceptions remain visible until their distinct isolation models are verified.
