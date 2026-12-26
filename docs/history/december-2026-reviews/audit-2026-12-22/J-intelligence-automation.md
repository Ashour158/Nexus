# J. Intelligence and automation assessment

**Overall: early.** Simple automation runs. Several rule types save and never act, and that is worse than not offering them.

## What was tested

| Feature | Result |
|---|---|
| Automation rules, create a task | 3 of 3 ran, with honest history when part failed |
| Lead assignment rules | 0 of 3 on the first build, 4 of 4 on the current one |
| Workflow Rules wizard | 0 of 3 ran (ADM-009) |
| Escalation rules | 0 of 7 started (ADM-036) |
| Deal approval process | Ignored: $50,000 and $60,000 deals closed (ADM-038) |
| Lead scoring rules | No effect (ADM-037) |
| Scheduled export | Failed with default settings, one trial (ADM-041) |
| Threshold alerts | Work only when a recipient exists, and the form cannot set one (ADM-021) |
| Deal health | Two of eight cases judged well (BIX-007) |

## Gaps

| Type | Missing |
|---|---|
| Triggers | First contact should move a new lead on. Acceptance should win the deal by default. Contract end should open a renewal |
| Actions | Close older quotes on acceptance. Set the invoice due date. Carry lead tasks to the deal |
| Escalations | Overdue leads and tasks. Approvals left waiting. Unassigned ticket breaches (not retested) |
| Reminders | Quote expiry, renewal, overdue invoices, deals without a next step |
| Decision support | Why a lead scored as it did, why a price changed, which rule a quote will use, why a rule was skipped |

## Misleading or unreliable output

- Deal health gave 71, "Healthy", to a $200,000 deal with one contact, a below-cost deal and a deal with three urgent tickets.
- It names recent activity as a strength on a customer with none, and always blames deal size (BIX-007). Codex reports that part of this advice was reworded in the new release.
- Customer health is 70 for every new customer and ignores tickets (MCS-005).
- The forecast service returns win chances of 91% to 97% with no history behind them (BIX-008). The deal page itself is honest and says there is too little history.
- Hot, warm and cold seeded leads all scored 50, and a rep could type a score of 99 (FRT-010).

## Worth building, in order

1. **Deal risk list:** no next step, one contact, margin below the floor, close date moved twice, open urgent ticket. Plain rules are enough.
2. **Daily number check:** compare dashboards with records and raise an alert when they differ.
3. **Renewal and health view:** contract end, late payment, breached tickets.
4. **Explained lead score:** the reasons beside the number, no manual edits.
5. **Weekly summary for leaders:** won, slipped, collected and at risk, each linked to its records.
6. **Predictions last:** show them only when enough closed deals exist, with their past accuracy.

## Not tested

Journeys, active cadences, AI agents, AI text, generated summaries, real message delivery and long-term learning.
