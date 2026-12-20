CREATE TABLE "CommissionOutcome" (
  "tenantId" TEXT NOT NULL,
  "dealId" TEXT NOT NULL,
  "dealVersion" INTEGER NOT NULL,
  "won" BOOLEAN NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("tenantId", "dealId")
);

-- Preserve the highest statement version. At equal versions an active split
-- takes precedence over a retired split for the same deal.
INSERT INTO "CommissionOutcome" ("tenantId", "dealId", "dealVersion", "won", "updatedAt")
SELECT DISTINCT ON ("tenantId", "dealId") "tenantId", "dealId",
  CASE WHEN "evidence"->>'dealVersion' ~ '^[0-9]+$' THEN ("evidence"->>'dealVersion')::int ELSE 0 END AS version,
  "holdReason" IS DISTINCT FROM 'Deal reopened. Reconcile the original award.' AS won, "updatedAt"
FROM "CommissionStatement"
ORDER BY "tenantId", "dealId", version DESC, won DESC, "updatedAt" DESC;
