ALTER TABLE "ApprovalStep"
  ADD COLUMN "delegatedFrom" text,
  ADD COLUMN "delegatedUntil" timestamp(3),
  ADD CONSTRAINT "ApprovalStep_delegation_pair" CHECK (
    ("delegatedFrom" IS NULL AND "delegatedUntil" IS NULL)
    OR ("delegatedFrom" IS NOT NULL AND "delegatedUntil" IS NOT NULL AND "delegatedFrom" <> "approverId")
  );
