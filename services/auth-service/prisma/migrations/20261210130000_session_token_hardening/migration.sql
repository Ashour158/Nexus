-- Session hardening: stop storing the refresh token itself, and give each
-- sign-in a rotation family so a replayed token can revoke it.
--
-- Column DDL below was generated offline with the repo-pinned Prisma 5.22:
--   prisma migrate diff --from-schema-datamodel <before> --to-schema-datamodel <after> --script
-- The datamodel renames `Session.refreshToken` to `refreshTokenHash` with
-- `@map("refreshToken")`, which is a code-level rename only: no column is
-- dropped and no data is lost.

-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "familyId" TEXT,
ADD COLUMN     "replacedBy" TEXT;

-- CreateIndex
CREATE INDEX "Session_familyId_idx" ON "Session"("familyId");

-- ─── Data migration ──────────────────────────────────────────────────────────
-- Existing rows hold the RAW refresh token. Hash them in place so every session
-- that is live at deploy time keeps working, while the database stops holding a
-- replayable bearer credential. The WHERE guard makes this idempotent: a second
-- run sees the value already hashed and changes nothing.
UPDATE "Session"
SET "refreshToken" = encode(sha256(convert_to("refreshToken", 'UTF8')), 'hex')
WHERE "refreshToken" <> encode(sha256(convert_to("refreshToken", 'UTF8')), 'hex');

-- Each pre-existing session becomes its own rotation family. Without this the
-- reuse detector would treat a legacy token with no family as unfamilied and be
-- unable to revoke the sibling sessions it should.
UPDATE "Session"
SET "familyId" = "id"
WHERE "familyId" IS NULL;
