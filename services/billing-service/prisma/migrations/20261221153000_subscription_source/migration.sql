-- Review duplicate links before rollout. Never silently merge billed periods.
CREATE UNIQUE INDEX "Subscription_finance_origin" ON "Subscription" ("tenantId", (metadata->>'financeSubscriptionId'))
 WHERE "deletedAt" IS NULL AND metadata->>'financeSubscriptionId' IS NOT NULL;
CREATE UNIQUE INDEX "Subscription_stripe_origin" ON "Subscription" ("stripeSubId")
 WHERE "deletedAt" IS NULL AND "stripeSubId" IS NOT NULL;
CREATE UNIQUE INDEX "Invoice_stripe_origin" ON "Invoice" ("stripeInvoiceId")
 WHERE "deletedAt" IS NULL AND "stripeInvoiceId" IS NOT NULL;
CREATE UNIQUE INDEX "Payment_completed_stripe_intent" ON "Payment" ("stripePaymentIntentId")
 WHERE "status" = 'COMPLETED' AND "stripePaymentIntentId" IS NOT NULL;
