# WhatsApp Business rollout

Apply CRM and communication migrations and the standard tenant policies. Deploy the Day 3 credit and settlement changes before enabling ERP aging ingestion. Configure the CRM and Finance service URLs and the internal service credential on the mesh. The payment and clearance providers must return a confirmed clearance and an HTTPS payment URL.

Set WHATSAPP_ROUTES to a JSON array. This is the global read-only routing table, kept outside tenant data so the webhook can select a verification secret before entering a tenant scope. One sending number per tenant is supported. Duplicate phone, WABA or tenant IDs fail closed.

    [{"tenantId":"workspace-id","wabaId":"123456","phoneNumberId":"987654","secretEnv":"WHATSAPP_WORKSPACE_SECRET","tokenEnv":"WHATSAPP_WORKSPACE_TOKEN"}]

Set the named secrets in the deployment secret store. Point the Meta callback at /api/v1/whatsapp/webhook/status with WHATSAPP_VERIFY_TOKEN and subscribe to messages. WHATSAPP_APP_SECRET alone only supports legacy delivery statuses. Configure PHONE_COUNTRY_BY_TENANT identically in CRM and Comm for national numbers. PHONE_DEFAULT_COUNTRY defaults to EG.

Record explicit consent with evidence or receive START or SUBSCRIBE. STOP takes precedence over opt-in at the same timestamp. Only approved templates synced in the last 24 hours can be used outside an open session. Sync the catalog in the composer. A quote approval template requires three positional body parameters (quote number, amount, currency) and two quick replies (approve and request changes). Optionally supply HTTPS document URL templates WHATSAPP_QUOTE_DOCUMENT_URL_TEMPLATE with {quoteId} and WHATSAPP_INVOICE_DOCUMENT_URL_TEMPLATE with {invoiceId}. The document host must enforce recipient access and expiry.

Buyer approval requires the same verified phone and unchanged quote snapshot. A code expires after five minutes or five attempts. No production sends are made by the tests. Ambiguous external payment or tax outcomes require provider reconciliation before retry. Treat the payment URL as sensitive. Run the ERP connector checks in the integration service rollout notes before enabling production delivery.

A buyer can reply `RESEND` once while the quote challenge is active. Replacement invalidates the earlier code without resetting failed verification attempts. The outbound message log records the delivery status and provider message ID without recording the code. If a webhook retry arrives during an interrupted send, delivery can be reclaimed after one minute while consent, quote validity and session checks still pass.
