-- Nullable on historical and active rows. Never expires automatically.
ALTER TABLE "Lead" ADD COLUMN "archiveHeldAt" timestamp(3);
ALTER TABLE "Account" ADD COLUMN "archiveHeldAt" timestamp(3);
ALTER TABLE "Contact" ADD COLUMN "archiveHeldAt" timestamp(3);
ALTER TABLE "Deal" ADD COLUMN "archiveHeldAt" timestamp(3);
