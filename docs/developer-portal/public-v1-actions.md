# Public API v1 approval and replay guide

When connecting through the Nexus web application, including public pilot staging, use the web origin followed by `/bff/integration/ext/v1`. Verify access with `GET /bff/integration/ext/v1/whoami` and an `Authorization: Bearer <token>` header. The direct gateway prefix `/api/v1/ext/v1` in the examples below is restricted on pilot staging. Both paths require API tokens. Select only the scopes your integration needs.

Use a sandbox tenant and test records. The steps below make persisted changes. Quote send runs the standard quote lifecycle and publishes `quote.sent`. It does not attest email delivery. Capture records an externally settled payment in the receivables ledger. It does not authorize a card or instruct a bank to transfer funds.

## Credentials and reads

Send the issued access token in `Authorization: Bearer <token>` to `/api/v1/ext/v1`. Get the credential's `tokenId` from `GET /whoami`. The server derives the tenant from that credential. The legacy `quotes:write` and `invoices:write` grants cannot authorize outbound actions.

List objects with `GET /contacts?limit=25`. Pass the opaque `nextCursor` back as `cursor` until the response returns null. Page sizes range from 1 to 200. A cursor belongs to a single tenant, credential and object name. Read detail via `GET /contacts/{id}`. Use `/custom-objects/{apiName}` for custom records.

Grant `crm:{resource}:read` for accounts, contacts, deals, leads, activities, notes, tickets and custom-objects. Grant `revenue:{resource}:read` for products, quotes, orders, invoices and payments. Reports and webhook subscriptions use `reports:read` and `webhooks:read`. To register a webhook, grant `webhooks:write` and POST a name, HTTPS targetUrl and events array to `/webhooks`. Only events marked `webhook: true` in the [event registry](../../contracts/events/registry.json) are accepted.

## Human approval

Use standard signed-in user sessions for approval endpoints, separate from the public token. Replace the example IDs with records in the same tenant.

1. An administrator can reuse an active policy for the action or create one with `POST /api/v1/approval/policies`. Use the appropriate action as the module and assign another authorized person as approver. For example, send `{"name":"ERP quote release","module":"quote.send","steps":[{"approverType":"USER","approverId":"USER_ID","order":1}]}`. Create a separate policy for `invoice.payment.capture`.
2. As the requester, use `POST /api/v1/approval/requests` with the relevant policy, module, record and exact action data shown below. Save the returned request ID.
3. Each required approver reviews the request and calls `POST /api/v1/approval/requests/{id}/approve` with `{}` from their own authorized session. The newest request for this module and record must be approved. Stale versions, changed payment details, an unrelated token and pending decisions are refused.

## Send a quote

Read `GET /api/v1/ext/v1/quotes/{id}` and use its numeric `version` in the approval request. Standard commercial rules, including any discount approval, still apply.

```json
{
  "policyId": "POLICY_ID",
  "module": "quote.send",
  "recordId": "QUOTE_ID",
  "data": { "tokenId": "TOKEN_ID", "quoteVersion": 4 }
}
```

Use the public credential with `revenue:quotes:write` and a fresh `Idempotency-Key`. Send `POST /api/v1/ext/v1/quotes/{id}/send` with `{"approvalRequestId":"APPROVAL_ID"}`. A successful response includes the quote number, status and send time.

## Capture an external payment

Use an issued, outstanding invoice and the original settlement reference. Keep the approval amount at exactly two decimal places in the invoice currency.

```json
{
  "policyId": "POLICY_ID",
  "module": "invoice.payment.capture",
  "recordId": "INVOICE_ID",
  "data": {
    "tokenId": "TOKEN_ID",
    "amount": "125.50",
    "currency": "SAR",
    "reference": "ERP-RECEIPT-42",
    "method": "WIRE"
  }
}
```

Use the public credential with `revenue:invoices:write` and a fresh `Idempotency-Key`. Send `POST /api/v1/ext/v1/invoices/{id}/capture` with this body.

```json
{
  "approvalRequestId": "APPROVAL_ID",
  "amount": "125.50",
  "currency": "SAR",
  "reference": "ERP-RECEIPT-42",
  "method": "WIRE"
}
```

Verify the returned payment ID with `GET /api/v1/ext/v1/payments/{id}` using `revenue:payments:read`. The invoice read endpoint shows the resulting balance and status.

## Retries

Every public v1 object write requires an `Idempotency-Key` of 1–200 characters. Reuse it only with the same path, credential and request content. Redis retains encrypted results for 24 hours. A different request under the same key returns 409. If a write times out with an uncertain outcome, reconcile the document or payment reference before attempting another write. Keep Redis available and configure a stable `PUBLIC_API_CURSOR_SECRET` of at least 32 characters or the integration encryption key. Rotation invalidates outstanding cursors.
