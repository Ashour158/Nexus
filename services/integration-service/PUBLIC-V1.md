# Nexus public API v1

Use the dashboard's integration credential as a bearer token. An authenticated
GET to `/api/v1/ext/v1/capabilities` returns the operation list, the token's
grants and the published version policy. The service also checks the current
tenant, resource and business rules when you call each operation. Use
`X-Nexus-Api-Version: v1` to pin the version. Check
`/api/v1/ext/meta/versions` before upgrading.

## Supported operations

Paths below are relative to `/api/v1/ext/v1/`. Each list and detail read uses
GET. Detail reads append `/:id`. A dash means no operation is published.

| Object path | Read scope | List | Detail | POST operation | Write scope |
| --- | --- | --- | --- | --- | --- |
| accounts | crm:accounts:read | Yes | Yes | — | — |
| contacts | crm:contacts:read | Yes | Yes | — | — |
| leads | crm:leads:read | Yes | Yes | — | — |
| activities | crm:activities:read | Yes | Yes | — | — |
| notes | crm:notes:read | Yes | Yes | — | — |
| deals | crm:deals:read | Yes | Yes | — | — |
| tickets | crm:tickets:read | Yes | Yes | — | — |
| custom-objects/:apiName | crm:custom-objects:read | Yes | Yes | — | — |
| reports | reports:read | Yes | Yes | — | — |
| products | revenue:products:read | Yes | Yes | — | — |
| orders | revenue:orders:read | Yes | Yes | — | — |
| payments | revenue:payments:read | Yes | Yes | — | — |
| quotes | revenue:quotes:read | Yes | Yes | Create and /:id/send | revenue:quotes:write |
| invoices | revenue:invoices:read | Yes | Yes | Create and /:id/capture | revenue:invoices:write |
| webhooks | webhooks:read | Yes | — | Create and /:id/deliveries/:deliveryId/replay | webhooks:write |

PATCH and DELETE are unavailable in this version. A token has no CRM user
role. Public CRM reads omit restricted fields and contact channels marked
do-not-email or do-not-call. A custom module with a field restriction requires
a user session. The presence of a channel does not establish marketing consent.

## Client behavior

1. Use the first page's `nextCursor` as the next request's `cursor` with the
   same credential and resource. Stop at null. Limit each page to 200 records.
2. Read the quota response headers. On HTTP 429, wait for `Retry-After`.
   Treat HTTP 503 from the quota service as unavailable.
3. Supply a unique `Idempotency-Key` for each intended POST. Retry the same
   path and body with the same token and key. The replay window lasts 24 hours.
   A pending HTTP 409 warrants reconciliation before submitting another write.
4. Verify the signature on the original webhook request bytes. Deduplicate by
   `X-Nexus-Idempotency-Key`. Automatic retries keep that key and increment
   `X-Nexus-Attempt`. Within a subscription, pending deliveries are processed
   in creation order with ID as a tie-breaker. Transient failure blocks newer
   events on that subscription until success or exhaustion. A terminal failure
   releases the queue. Manually replaying a failed delivery after subsequent
   successes can deliver historical data, so compare the source revision first.

The sample clients in `src/__tests__/public-v1.test.ts` and
`src/__tests__/webhook-delivery.test.ts` exercise the HTTP contract and a
deterministic receiver with all vendor traffic disabled.
