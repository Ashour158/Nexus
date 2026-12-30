ALTER TABLE "ServiceEstimate" ADD COLUMN "deskSource" JSONB;
ALTER TABLE "ServiceEstimate" ADD CONSTRAINT "service_estimate_authority" CHECK (
  ("deskSource" IS NULL AND "ticketId" NOT LIKE 'desk:%') OR
  ("deskSource" IS NOT NULL AND jsonb_typeof("deskSource") = 'object'
   AND "deskSource" ?& ARRAY['deskTenantId', 'pairId', 'epoch', 'caseId']
   AND "ticketId" = 'desk:' || ("deskSource"->>'deskTenantId') || ':' || ("deskSource"->>'caseId'))
);
