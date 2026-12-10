-- ============================================================================
-- Two bearer credentials stored in the clear, hashed in place
-- ============================================================================
--
-- PasswordReset.token and User.bookingToken were stored as the credential itself.
-- A database dump, a backup, or a log that captured the row could be replayed into
-- a working reset link or a working public booking link. Session already stores
-- only a SHA-256 hash (20261210130000), and Invitation hashes its link token, so
-- this makes the two remaining ones match the shape the rest of the schema uses.
--
-- WHAT BREAKS, DELIBERATELY: reset links and booking links issued before this
-- migration stop working. The plaintext no longer exists anywhere, so it cannot be
-- re-hashed. The code that issues them hashes before storing, and the code that
-- consumes them hashes before comparing, and both ship in the same deploy as this
-- file.
--
-- NO EXTENSION: sha256() is built into Postgres 11 and later, so this does not
-- depend on pgcrypto being installed. (It is in the stock image via init.sql, but a
-- managed database that has not been given the extension would fail this migration
-- at the point where it is already re-hashing rows.) convert_to is what makes the
-- value the same bytes the application's createHash('sha256') hashes.
--
-- THE GUARD MAKES IT IDEMPOTENT: a value that is already 64 lowercase hex
-- characters is a hash and is left alone. The one case this mis-reads is a
-- plaintext token that was itself 64 hex characters, which no issuer produces.
--
-- Idempotent: safe to re-run.
-- ============================================================================

UPDATE "PasswordReset"
   SET token = encode(sha256(convert_to(token, 'UTF8')), 'hex')
 WHERE token IS NOT NULL
   AND token !~ '^[0-9a-f]{64}$';

UPDATE "User"
   SET "bookingToken" = encode(sha256(convert_to("bookingToken", 'UTF8')), 'hex')
 WHERE "bookingToken" IS NOT NULL
   AND "bookingToken" !~ '^[0-9a-f]{64}$';
