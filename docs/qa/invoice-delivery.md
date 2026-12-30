# Optional invoice delivery adapter

Apply the invoice delivery migration and configure both variables in the finance service only. Leave them unset to disable delivery. Issuance alone never sends a customer message.

* `INVOICE_DELIVERY_URL` must be an HTTPS endpoint controlled by the deployment operator.
* `INVOICE_DELIVERY_SECRET` must be a dedicated high-entropy shared secret of at least 32 characters.

A user with invoice update permission explicitly requests delivery or checks its status. The adapter receives a JSON POST containing `tenantId`, `invoiceId`, `accountId`, `key`, `nonce` and `action`. Validate `X-Nexus-Signature` as the lowercase hex HMAC-SHA256 of the UTF-8 string `request.` followed by the exact request bytes. Match `key` against the Idempotency-Key header. Verify tenant and account ownership, issue state and billing recipient independently before sending. Resolve the authoritative invoice from its reference. Never take the recipient from a user-supplied address.

Persist the key per tenant across retries and restarts. A `deliver` request must return existing pending or delivered outcomes without resending. A definitively failed attempt may be retried under the same key after reconciling the provider. A `status` request only checks the existing operation. Support both actions even if the client timed out. Reconcile against a provider-side idempotency key before retrying any ambiguous send.

Return a 2xx JSON response of up to 4096 bytes with the same `key` and current `nonce`, a non-sensitive opaque `reference` (1–200 characters) and a `state` of `FAILED`, `QUEUED`, or `DELIVERED`. Sign the response in `X-Nexus-Signature` with the same algorithm using the prefix `receipt.` instead of `request.`. Only report delivery when the provider confirms it. Acceptance by a mail relay is queued. The operator uses **Check delivery** to read updated status. Unsigned, mismatched and timed-out receipts remain unconfirmed.

Before enabling this in a live environment, verify recipient resolution, provider deduplication and delivery receipt handling with a test tenant and approved sandbox recipient.
