-- Token rotation.
--
-- Rotating a token issues a new secret and lets the old one keep working until
-- the end of a grace window (recorded as the old row's expiresAt), so a caller
-- can deploy the new secret without a gap. rotatedAt marks the row that was
-- replaced; rotatedFrom on the new row points back at it, so the chain is
-- auditable.

ALTER TABLE "ApiToken"
  ADD COLUMN "rotatedAt" TIMESTAMP(3),
  ADD COLUMN "rotatedFrom" TEXT;
