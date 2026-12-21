# Sales pilot acceptance

Use synthetic workspaces and a test payroll reference. Keep outbound delivery disabled for the rehearsal. The pilot owner should record the build, seller role, task duration, any help needed and observed result for each run.

## Preparing a workspace

- Apply the Auth, CRM and Incentive migrations before starting the updated services. Sign in again to refresh grants. Keep the application database role subject to tenant policies.
- Set `CRM_FIRST_TOUCH_MINUTES` to the approved response window. Review existing assignments, deadline configuration and routing capacity before handing the queue to the team.
- Enable in-app task reminders for pilot sellers and confirm one arrives. Do not rely on external callback channels. Treat first touch as completed outreach, not proof of a reply. Calls, emails, meetings, demos, follow-ups, proposals and negotiations qualify. The earliest completion is on time through the deadline. Missing completion timestamps leave timing unknown.
- Use synthetic quotes. Use two sellers to check each other's quote details, exports, sending, discounts, approval and conversion. Verify scoped sellers cannot access a peer's quote. Check a known direct report with a manager login to detect an unavailable reporting hierarchy.
- Give individual sellers `commission:dispute` to read and challenge only their own statements. The Auth migration updates existing built-in sales reps with the expected own-lead grant. Review custom grants separately.
- Assign `commission:approve` and `commission:pay` to separate staff. Existing finance roles need an explicit payment-confirmation grant. New finance roles include both capabilities, but the service still requires three distinct people on each award. Recording a payroll reference does not transfer money. Historical approvals with no independent reviewer need reapproval. Existing paid statements retain their original evidence.
- Check tenant reminder policies, enabled channels, quiet hours and delivery workers. Callbacks use the chosen customer time zone and save the absolute due time. The scanner checks for a due callback within 15 minutes after its scheduled time. Respect delivery preferences during tests.
- For automated cadence email, the internal communications service returns receipt states by execution ID. A trusted adapter can post a delivery or bounce with execution ID and reference to `/api/v1/internal/outbox/cadence-outcome`. Keep this interface inside the authenticated service network. Provider integration and live receipts need separate validation.
- Use UTC reporting periods. Pace uses Monday through Friday in UTC unless a [sales calendar](SALES_CALENDARS.md) is configured. Forecast coverage includes individual contributors in the organization chart and owners with sales, quota or submission data. Review non-selling staff before locking a period.

## Acceptance checklist

| # | Scenario | Expected behavior |
|---|---|---|
| 1 | Find an older prospect among 152 leads | Both views, counts and filtered export agree. Returning from a record preserves the search. |
| 2 | Fill the only assignment slot, convert and retry | The slot can be reused once. Transfer, archive and restore reconcile with active ownership. |
| 3 | Open the 51st linked quote and order | Reference, value and currency match Finance. Denied and unavailable reads stay distinct from empty results. |
| 4 | Compare individual and team performance with 51 deals and 101 activities | Period, currency, attainment above 100% and exchange-rate gaps agree. |
| 5 | Challenge a statement, resolve it and confirm payroll | The beneficiary cannot approve or confirm. A second reviewer supplies matching amount, currency and reference. Disputes and holds block payment. |
| 6 | Auto-route to another owner, then try manual assignment | The desk confirms the handoff without requiring access to the recipient's record. Inspect the unassigned and overdue queues. |
| 7 | Log external outreach and compare transport receipts | A manual log never increases the provider-accepted count. Delivery, bounce, suppression and failure are separate outcomes. |
| 8 | Schedule 15:00 in Riyadh, retry, change time, reload in another zone | One callback exists at 12:00 UTC. Changed retries conflict. Reschedule the existing task and check the reminder once. |
| 9 | Advance a deal with missing evidence | The requirements identify missing fields and preserve edits. An unauthorized seller cannot bypass the rules. |
| 10 | Check an unsuccessful quote delivery | The owner sees the delivery exception before any buyer-waiting state. Verify eligibility before retry. |
| 11 | Compare 30, 60 and 90 day notice terms | Action due uses the notice deadline. Expiring soon remains a separate measure. |
| 12 | Submit 600 and adjust to 710 | The original amount, +110 change, reviewer, reason and time survive reload. Record any missing submissions or quotas before locking. |
| 13 | Coach one of two same-name sellers | The task is tied to the correct seller and visible to the manager. A peer cannot read the private assessment. |
| 14 | Plan a meeting against record 501 | Refresh Visits before departure. Verify its linked record is cached, go offline, capture a note, change ownership on the server and reconnect twice. Inspect conflicts and ensure the note is never lost or duplicated. |

## Pilot access and recovery checks

Use synthetic records for the first rehearsal. Assign a renewals owner with `contracts:read` and a reporting owner. Check the seller roster against the organization chart before comparing coverage. Confirm the calendar against local closures and check the first-touch SLA on a late call, voicemail and logged reply.

- Use Transfer renewal on an active contract. This moves contract ownership too. Verify that a disabled member, a member without contract access and a stale version cannot take ownership. Reload as the new owner and check Assigned to me.
- Compare cadence totals on a run above 5,000 records. Repeated executions count separately in email outcomes and only once per enrollment in step reach.
- Disable the reporting hierarchy in an isolated test and confirm a manager gets an incomplete-results warning. Restore access and retry.
- Review the callback panel under Notifications. It shows up to 20 recent due callbacks from the last week, with unsent alerts first. Verify the in-app alert before marking the callback complete.

- Give two sellers different orders in the same workspace. Check lists, direct links, order edits, payment schedules, deliveries and invoice creation. Each seller should see only their own orders. A manager with team scope should see only their team, falling back to their own orders when the reporting hierarchy is unavailable.
- Confirm a seller with `quotes:update` alone cannot cancel an order or its remaining quantities. A desk reviewer needs both `quotes:update` and `quotes:approve` within their scope. Confirm that the cancellation reason is saved.
- Simulate an unavailable callback channel at the scheduled time. Restore it within the 15-minute window and check for one alert. Cancel a second callback during the outage and keep a third unavailable through expiry. Neither should alert after recovery.
- Rehearse a rescheduled field visit and a lead-only meeting. Verify details online before departure when a mobile record is missing. Record offline gaps separately from successful follow-ups.

## Pilot exit

Run the visit scenario on a physical handset. The device uses a 24-hour snapshot of planned meetings and a bounded cache of 500 records per kind. Treat missing details or an incomplete refresh as a reason to check the meeting online before departure.

Measure at least 90% unassisted completion and median call plus follow-up time under 60 seconds. Require zero missed test leads, incorrect customer commitments, unauthorized payment confirmations or lost offline visits. These are proposed acceptance criteria. Real employee acceptance and business outcomes require observations during the pilot.
