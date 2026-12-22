-- Historical signup templates. Only original open rows with paired sample
-- accounts, matching names, source, currency and amount qualify.
ALTER TABLE "Deal" ADD COLUMN "isWorkspaceSample" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Deal" d SET "isWorkspaceSample" = true
FROM "Account" a
WHERE a.id = d."accountId" AND a."tenantId" = d."tenantId"
  AND 'nexus:sample' = ANY(a.tags) AND 'nexus:sample' = ANY(d.tags)
  AND d.source = 'nexus:sample' AND d.status = 'OPEN' AND d.currency = 'USD'
  AND (a.name,d.name,d.amount) IN (
    ('Northwind Trading','Northwind renewal',48000),
    ('Northwind Trading','Northwind expansion',9000),
    ('Cedar & Co','Cedar rollout',12500)
  );
