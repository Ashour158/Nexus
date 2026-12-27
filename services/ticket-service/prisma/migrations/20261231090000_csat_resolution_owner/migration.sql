-- Do not attribute legacy responses to a later assignee.
ALTER TABLE "CsatSurvey" ADD COLUMN IF NOT EXISTS "resolutionAssigneeId" TEXT;
