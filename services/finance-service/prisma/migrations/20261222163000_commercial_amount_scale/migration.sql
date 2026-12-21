-- Preserve the existing integer range when adding a third fractional digit.
BEGIN;
ALTER TABLE "Product"
  ALTER COLUMN "listPrice" TYPE numeric(19,3),
  ALTER COLUMN "cost" TYPE numeric(19,3);
ALTER TABLE "PriceTier"
  ALTER COLUMN "unitPrice" TYPE numeric(19,3);
ALTER TABLE "Quote"
  ALTER COLUMN "subtotal" TYPE numeric(19,3),
  ALTER COLUMN "discountAmount" TYPE numeric(19,3),
  ALTER COLUMN "taxAmount" TYPE numeric(19,3),
  ALTER COLUMN "total" TYPE numeric(19,3),
  ALTER COLUMN "baseTotal" TYPE numeric(19,3),
  ALTER COLUMN "marginTotal" TYPE numeric(19,3);
ALTER TABLE "QuoteApprovalTier"
  ALTER COLUMN "minAmount" TYPE numeric(19,3);
ALTER TABLE "QuoteLine"
  ALTER COLUMN "listPrice" TYPE numeric(19,3),
  ALTER COLUMN "unitPrice" TYPE numeric(19,3),
  ALTER COLUMN "discountAmount" TYPE numeric(19,3),
  ALTER COLUMN "taxAmount" TYPE numeric(19,3),
  ALTER COLUMN "lineTotal" TYPE numeric(19,3);
ALTER TABLE "DiscountRequest"
  ALTER COLUMN "requestedDiscountAmount" TYPE numeric(19,3);
ALTER TABLE "SalesOrder"
  ALTER COLUMN "subtotal" TYPE numeric(19,3),
  ALTER COLUMN "taxAmount" TYPE numeric(19,3),
  ALTER COLUMN "discountAmount" TYPE numeric(19,3),
  ALTER COLUMN "total" TYPE numeric(19,3);
ALTER TABLE "Contract"
  ALTER COLUMN "totalValue" TYPE numeric(19,3);
ALTER TABLE "Subscription"
  ALTER COLUMN "unitPrice" TYPE numeric(19,3),
  ALTER COLUMN "mrr" TYPE numeric(19,3),
  ALTER COLUMN "arr" TYPE numeric(19,3);
ALTER TABLE "Invoice"
  ALTER COLUMN "withholdingAmount" TYPE numeric(19,3),
  ALTER COLUMN "pendingChequeAmount" TYPE numeric(19,3),
  ALTER COLUMN "subtotal" TYPE numeric(19,3),
  ALTER COLUMN "taxAmount" TYPE numeric(19,3),
  ALTER COLUMN "discountAmount" TYPE numeric(19,3),
  ALTER COLUMN "total" TYPE numeric(19,3),
  ALTER COLUMN "paidAmount" TYPE numeric(19,3),
  ALTER COLUMN "creditedAmount" TYPE numeric(19,3);
ALTER TABLE "InvoiceCredit"
  ALTER COLUMN "netAmount" TYPE numeric(19,3),
  ALTER COLUMN "taxAmount" TYPE numeric(19,3),
  ALTER COLUMN "amount" TYPE numeric(19,3);
ALTER TABLE "Payment"
  ALTER COLUMN "amount" TYPE numeric(19,3);
ALTER TABLE "VendorProduct"
  ALTER COLUMN "costPrice" TYPE numeric(19,3);
ALTER TABLE "ProductKit"
  ALTER COLUMN "listPrice" TYPE numeric(19,3);
ALTER TABLE "ProductKitItem"
  ALTER COLUMN "unitPrice" TYPE numeric(19,3);
ALTER TABLE "PriceBookEntry"
  ALTER COLUMN "unitPrice" TYPE numeric(19,3);
ALTER TABLE "ProductOption"
  ALTER COLUMN "priceDelta" TYPE numeric(19,3);
ALTER TABLE "ConfigRule"
  ALTER COLUMN "adjustment" TYPE numeric(19,3);
ALTER TABLE "PaymentProof"
  ALTER COLUMN "amount" TYPE numeric(19,3);
ALTER TABLE "PdcInstrument"
  ALTER COLUMN "amount" TYPE numeric(19,3);
COMMIT;
