-- Keep the signer attestation and rejection reason a customer gives in the quote portal.
ALTER TABLE "PortalAuditLog" ADD COLUMN "attestation" JSONB;
