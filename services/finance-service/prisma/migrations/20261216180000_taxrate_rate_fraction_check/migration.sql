-- "TaxRate"."rate" is a FRACTION: 0.15 means 15%. Zero is a real rate (zero-rated
-- supply); no row at all means "no rate configured", and the invoice issuer refuses
-- that rather than inventing one.
--
-- The pricing engine and the AR invoice issuer both read the column as a fraction and
-- multiply by 100. The settings page used to post percent (it defaulted to 15), and the
-- REST route had no upper bound, so a tenant configuring VAT through the UI would have
-- taxed every quote at 1500%. The writers now agree; this makes the database the last
-- line, so any writer, present or future, is bound by the same range.
--
-- What this migration can and cannot say about existing data: nothing in the source
-- tree inserts a TaxRate row outside the REST route, the GraphQL mutation and the
-- settings page, and none of them is seeded, so the tree contains no rows. A deployed
-- database might still hold rows created through the old settings page (percent
-- values). The constraint is added NOT VALID for that reason: it refuses every new or
-- changed row from now on, and it cannot fail the deploy on a row it did not write.
-- To check and then enforce on existing rows:
--   SELECT id, "tenantId", rate FROM "TaxRate" WHERE rate < 0 OR rate > 1;
--   (fix any rows listed: a value of 15 means 0.15)
--   ALTER TABLE "TaxRate" VALIDATE CONSTRAINT "TaxRate_rate_fraction_check";
-- Postgres orders NaN above every number, so NaN is refused by the upper bound.
ALTER TABLE "TaxRate"
  ADD CONSTRAINT "TaxRate_rate_fraction_check"
  CHECK ("rate" >= 0 AND "rate" <= 1) NOT VALID;
