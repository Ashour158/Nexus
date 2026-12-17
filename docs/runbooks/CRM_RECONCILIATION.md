# CRM reconciliation

## Ownership and privacy

Administrators use Settings → Data ownership & privacy. Verify both users and select the CRM objects to reassign. The old owner may be inactive. The new owner must be active in the same tenant. A transfer changes the owner of accounts, contacts, leads, deals and activities in the selected modules. It preserves note authorship. Pause new assignments to the departing owner before starting the transfer.

The auth service records the request and attempts the CRM operation immediately. The job list shows module counts, requester, time and attempts. The CRM transaction persists its receipt with the transfer. On a timeout, open the job list again after two minutes. Retry the failed job using the same ID so the receipt can reconcile a committed transfer without touching newer records. Creating a different job is a new instruction to change ownership.

Exports cover CRM contact and lead profile fields only. Search by profile ID when an email is shared or ambiguous. Compare the counts and review the JSON before any release. Other services, notes and communications need separate review. Email matching reads decrypted tenant profiles in pages. A search with more than 500 matches per object fails, so narrow it to one profile ID. Downloads require an administrator in the same tenant. They expire one day after completion. The next job-list read clears expired encrypted results. Failed jobs retain their encrypted input for retries. Configure ENCRYPTION_MASTER_KEY and the shared service token in auth and CRM before use.

## Forecasts and exchange rates

Select an absolute UTC period. A rep can submit one original snapshot per period. Blank monetary inputs use that rep’s cumulative commit, best case and pipeline categories. A manager can record an override after submission while the period is open. The override preserves the original commitment. Prior quarters are read-only. An unavailable attainment is a signal to check the analytics service, the revenue quota and its currency. A month has no quarterly attainment proxy.

Revenue and funnel queries, aggregate reports and their detail queries use current rates against the original amounts. The FX date reports the latest lookup time. This is a current-rate management view. To reconcile historical financial statements, retain the original accounting rates separately. Correct missing pairs in finance and refresh. Compare totals using the same base, period and FX snapshot. Replay any failed planning projection events after rate repair.

## Commissions

Revenue plans accrue on a win. Margin requires evidence from the win or a single accepted, signed or converted quote with matching currency. Before approval the service verifies the quote margin. For cash plans the chosen threshold is the percentage of booked deal value covered by fully paid, order-linked invoices in the same currency. Partially paid invoices do not contribute. Reconcile again after a payment or cheque bounce if an event failed.

Approval and payment recheck the current entitlement. A reversal clears an unpaid approval. A paid statement keeps the original payment and shows the signed adjustment due. Payroll must reconcile that adjustment separately. No funds are moved. Reopened deals and legacy margin records require manual review.
