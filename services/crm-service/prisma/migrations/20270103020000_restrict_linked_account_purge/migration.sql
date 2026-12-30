-- A deal has its own archive hold, retention window and purge authorization.
-- Removing its account must never bypass those independent protections.
ALTER TABLE "Deal"
  DROP CONSTRAINT "Deal_accountId_fkey",
  ADD CONSTRAINT "Deal_accountId_fkey"
    FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
