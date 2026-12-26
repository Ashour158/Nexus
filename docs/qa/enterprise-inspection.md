# Enterprise sales acceptance

## Role and data checks

In an isolated workspace with private deals, create two open opportunities with different owners and a confirmed reporting currency. Give one seller a manual share. As each role, compare readable deals with the forecast, weekly inspection, planning ledger and report exports. Repeat after revocation, a manager change and a forecast freeze. Changing an unreadable amount must never move that user's total. A historical aggregate without enough information to filter it must be denied. A service error must never grant access.

Create a new deal as a rep, pick a non-default pipeline and stage, expire the session, sign back in and wait for the dependent options. Confirm both values. Verify keyboard focus on opening, tabbing and closing a contact dialog. Merge a contact with no email with the only holder of an address. Confirm the survivor is searchable and an unrelated address conflict still rolls back. Check commission recalculation after a margin correction and a rejected self-approval.

## Reading the inspection view

Open Forecast and expand Inspect pipeline movement. The view uses the currently readable portfolio across all periods. It compares with the first actual capture of the selected UTC week. Archived, dormant and sample deals are outside the portfolio. Membership can change when access or ownership changes. A missing observation does not establish that a deal is new. A changed stage may be a regression. A pushed close date requires two dates. Follow-up suggestions are rules based on the record's dates.

The weighted estimate covers opportunities that were open at capture and due before today. Won value uses actual close dates through yesterday for that same cohort. Variance is won value minus the estimate. Compare one original currency at a time. Currency changes and missing inputs exclude a record from the comparison. Earlier two-decimal captures retain their original precision. The comparison measures sales bookings, not collected cash or recognized revenue.

## Comparing open value

The opening and closing figures use currently readable records with the same known owner at both observations, matching currency, valid amounts and known statuses. Closed opportunities contribute zero to the corresponding open balance. An opportunity won for a different amount removes its full opening value from open pipeline. The bookings comparison above separately uses the actual won value. Click the movement filters to inspect the deals.

Weekly samples taken before ownership capture began have no ownership evidence. A transfer is reported only if the two known owners differ. This comparison cannot detect a transfer away and back between captures or reconstruct access that has since been revoked. An absent snapshot is never counted as newly created revenue. The 30-day stage reminder uses UTC dates and is a rule, not a model prediction.

The creation filter requires the CRM record's readable creation timestamp to fall after the end of the UTC comparison week. Records created within that week without a capture remain unclassified. Creation is separated from comparable value changes. The signed amount on each comparable deal is its contribution to the net change.

Forecast sample lists exactly the records behind the bookings comparison. Mean absolute error averages each record's absolute difference between weighted and realized bookings. Overestimates and underestimates cannot cancel in this metric. Actual win rate counts wins booked before today divided by the full eligible cohort, including deals still open. This is a provisional comparison against the latest outcomes. It does not measure the accuracy of a trained classifier.

To reproduce the recovery check, pick a rule on an open opportunity, review its follow-up, and simulate a lost response after task creation. Retry without changing the request. Verify one linked task in Tasks and check it after reloading. Confirm the action is absent for a user without task creation rights.

## Repeatable isolation and capacity checks

Use a disposable loopback PostgreSQL database named qa_ followed by a unique suffix. Apply the CRM schema and set QA_CRM_DATABASE_URL to that database. Set QA_INSPECTION_LOAD=1 and run the following from the repository root with the CRM Prisma client generated.

```sh
pnpm exec vitest run --maxWorkers=1 sales-snapshot.integration.test.ts
```

This opt-in check creates 10,000 deals across 500 owners. It issues simultaneous Fastify requests in bursts of 50, 100, 250 and 500. Each response must return exactly the caller's 20 deals and 22.500 KWD. It records p95 elapsed time per burst. The harness supplies test identities and bypasses the gateway, browser and login. Repeat on representative isolated infrastructure with authenticated sessions, sustained mixed writes and reads, and production-sized data before making a capacity commitment.

Run a restore to a separate empty database, verify tenant counts, three-decimal amounts, policies and application reads, and measure recovery time. Keep real provider credentials, outbound delivery and live payments disabled during synthetic testing. Provider acceptance and recovery of an actual encrypted backup require separate evidence.
