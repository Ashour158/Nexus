# Service costs and labor review

Use the ticket service migration `20270103001000_service_labor_review` and regenerate the matching Prisma client before deploying the API. The application role needs SELECT and INSERT on `ServiceLaborReview` under the same tenant policy as the ledger. This migration adds a table and has no backfill. Keep it and its audit history when rolling the service back. Reapply the previous client with the previous binary. Never delete reviewed rows to roll back.

## Operator workflow

1. Post the accounting line in the CRM ticket's service costs panel with a unique accounting source. Desk work requires an authorization for the case, amount and source. CRM-only work has no Desk dependency.
2. Another reviewer with ticket read and update plus billing read and manage selects **Review labor**. The posting actor and the Desk authorizer cannot approve it. Use an approved payroll register or rate sheet and the approved overhead policy. Record a unique timesheet allocation line, work date, minutes, cost rate, reference to the rate and policy revision, and overhead rate in basis points. Do not include employee names or attach payroll exports.
3. Confirm the evidence. The API checks the rounded shift cost against the original posting under the ticket lock. The currency must match. A new review uses `POST /api/v1/tickets/:id/service-ledger/labor-reviews`. An unchanged retry by the reviewer returns the existing receipt. A reused shift line is rejected within the tenant, including across tickets.
4. Check the statement by currency. Direct contribution remains revenue less direct costs. For each reviewed line the system rounds the hourly rate times minutes divided by 60 to the currency's minor unit, then rounds posted labor times the overhead basis points divided by 10,000. Both use positive half-up rounding. The reviewed contribution subtracts those allocations once. No new customer charge, invoice, payroll entry or general-ledger posting is created.
5. If an entry is incorrect, reverse it with a reason and submit a corrected accounting line and a newly versioned timesheet line. Both the original review and the reversal remain visible. A partial review or an absent labor line leaves overhead unknown. The system never assumes zero overhead without an explicitly reviewed zero rate.

## Verification and limits

Run `scripts/qa/desk-contribution.py` only in the disposable private pilot alongside `desk-operations.py`. It creates synthetic accounting and time entries and uses independent login sessions. KWD 12.345 labor at 15% yields KWD 1.852 overhead and KWD 6.482 remaining contribution. USD 18 and USD 2 labor yield USD 3 overhead and USD 7 remaining contribution. Negative checks cover self-review, inconsistent cost and changed requests.

The application records attestations against referenced approved documents. It does not connect to an external payroll provider, approve the cost accounting method, or attest the contract's full profitability. Finance must confirm the local source documents, completeness and policy before launch.
