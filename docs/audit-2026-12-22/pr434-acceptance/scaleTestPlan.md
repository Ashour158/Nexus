# Scale test proposal (not executed)

Nothing here was run. Load tests are forbidden on the shared pilot, and nothing in this report says how many users Nexus can carry.

## Rules
- Run only on an isolated environment, on the exact release under test, with the same service layout as production. Record CPU, memory, database size, replica count and settings.
- Use synthetic data only. Mail, payment and tax providers are replaced with local stand-ins.
- Run every cell three times after a 10 minute warm-up. Report the median and the worst run.
- Seats, workers and requests per second are three different numbers. Report all three.

## Data set: six months of history (starting values, to be agreed)

| Per workspace | 50 seats | 250 seats | 1,000 seats |
|---|---|---|---|
| Companies | 5,000 | 25,000 | 100,000 |
| Contacts | 15,000 | 75,000 | 300,000 |
| Leads | 20,000 | 100,000 | 400,000 |
| Deals (3 currencies) | 4,000 | 20,000 | 80,000 |
| Activities and tasks | 150,000 | 750,000 | 3,000,000 |
| Tickets | 5,000 | 25,000 | 100,000 |
| Quotes, orders, invoices | 6,000 | 30,000 | 120,000 |

Ownership is uneven on purpose: the top 10% of reps own 40% of the records. Every size is tested with 10, 50 and 200 concurrent workers: 9 cells.

## Work mix per worker (30 minutes, 3 to 10 seconds between actions)

| Share | Action |
|---|---|
| 35% | Open a list, filter, go to the next page |
| 20% | Open a record |
| 15% | Edit and save |
| 10% | Dashboard or report |
| 8% | Search |
| 5% | Log a call or create a task |
| 4% | Transfer an owner |
| 2% | Quote, accept, convert, invoice |
| 1% | Export or import 5,000 rows |

## Fault and contention cases
1. 50 pairs edit the same deal: one save wins, one is told, no lost text.
2. 50 pairs transfer the same deal: one owner, one notification.
3. 100 buyers accept two competing offers at once: one accepted offer, one order, one invoice each.
4. Every create button is double-clicked: one record each.
5. Restart each service, the queue and the database connection during load: no lost or repeated outcome.
6. Assignee picker with 501 agents: find and assign records 101 and 500.

## What to record for each cell
Environment and release; workload; requests per second; p50, p95 and p99 per action; error rate by type; queue delay p50, p95 and p99; and correctness checks after the run.

**Correctness after each run:** dashboard totals equal the source records per currency; orders per accepted offer = 1; invoices per order line = 1; no record visible outside its owner's scope; notifications sent = assignments made.

## Suggested pass marks (to be agreed by the owner before the run)

| Measure | Pass mark |
|---|---|
| Open list or record | p95 under 1 s, p99 under 2.5 s |
| Save | p95 under 1.5 s |
| Dashboard or report | p95 under 3 s |
| Errors | under 0.1%, none on money actions |
| Queue delay (notifications) | p95 under 10 s |
| Correctness | zero differences |
