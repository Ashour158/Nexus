-- Widen in place, retaining all sixteen existing integer digits.
ALTER TABLE "Deal" ALTER COLUMN "amount" TYPE DECIMAL(19,3);
ALTER TABLE "DealProduct" ALTER COLUMN "unitPrice" TYPE DECIMAL(19,3), ALTER COLUMN "lineTotal" TYPE DECIMAL(19,3);
ALTER TABLE "QuoteProjection" ALTER COLUMN "totalAmount" TYPE DECIMAL(19,3);
