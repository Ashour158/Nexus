# Sales and intelligence verification

These are reproduction steps for an isolated tenant. Browser, database, event and independent reviewer evidence remains open. No schema migration is required. Record the deployed SHA, role grants, timezone, request IDs and before/after counts without customer data.

## My Day

1. Sign in as an activities reader with own-scope update, deals read and leads read. Open the dashboard and choose My day. Prepare an owned meeting starting in five minutes, an overdue urgent task, a planned call, an overdue first-touch lead, a due cadence step, an unread message and two owned deals closing today in different currencies. Include a cancelled activity, another seller’s task and an activity linked to the cadence.
2. Verify the imminent meeting ranks first. Use Next item to reach the urgent task. Check both deals appear, pipeline totals follow the currency selector and the cadence task appears once. Open the lead and message without initiating any call or send. As an assigned approver, open Review request. Revoke approval access and verify the request disappears.
3. On a task, snooze by 30 minutes. Inspect the reschedule PATCH and its If-Match header. Check the next item opens only after success. Reload Tasks to verify the new date. Repeat with a stale version and a denied user. Confirm no write and no false success.
4. Own-scope users must have no Reassign control. With team update access, choose a valid team member and reassign. Check the owner PATCH and If-Match. Verify the recipient sees one task after signing in and the sender no longer sees it. Retry with a different team, second tenant and private coaching task. Check service denials and unchanged ownership.
5. Trigger a rejected sales snapshot refresh after a successful one. Check prior names, close dates and pipeline totals disappear. Repeat on mobile and desktop in English and Arabic with keyboard navigation. Record elapsed time and steps against baseline 06e68447.

## Prediction models

1. In a non-production tenant use 36 eligible, mixed completed deals, then add one more. Exclude sample and deleted records. With settings read and write, open /settings/ai-models. At 36 records retraining should leave the active version unchanged. At 37 verify seven held out and 30 training rows. Order by creation date descending and then ID descending. Repeat for lead conversion.
2. Compare persisted holdout Brier error with the mean squared error from predicting the training positive rate on each held-out row. Check single-outcome warnings and verify scheduled candidates stay inactive. This evaluation uses retrospective features. Prospective validation, drift review and impact measurement remain open.
3. Record the current active model ID. Retrain again, cancel rollback and verify no write. Then confirm rollback. Check POST /api/ai/models/rollback, reload and verify the exact prior version is active. On first activation, rollback should return to defaults. Only newly trained manual models carry predecessor metadata.
4. Verify replay, a stale active ID, a candidate ID and a different tenant’s ID cannot change the active version. Race two rollbacks and reconcile the active version and retirement metadata. A settings reader without write access should see no retrain or rollback control and receive a direct API denial. Rollback affects future scoring. Check stored predictions separately after rescoring.
