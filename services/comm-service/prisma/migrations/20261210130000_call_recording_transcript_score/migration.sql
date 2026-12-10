-- Recording metadata, transcript and score on a call.
--
-- The audio itself is not stored here: recordingStoragePath is a bucket key, and
-- transcriptText is the text a transcription provider produced from it. Both are
-- additive columns so existing CallLog rows and their consumers are untouched.

ALTER TABLE "CallLog"
  ADD COLUMN "recordingProvider" TEXT,
  ADD COLUMN "recordingStoragePath" TEXT,
  ADD COLUMN "recordingFormat" TEXT,
  ADD COLUMN "recordingDurationSec" INTEGER,
  ADD COLUMN "recordingSizeBytes" INTEGER,
  ADD COLUMN "recordingStatus" TEXT,
  ADD COLUMN "recordingCapturedAt" TIMESTAMP(3),
  ADD COLUMN "transcriptStatus" TEXT,
  ADD COLUMN "transcriptProvider" TEXT,
  ADD COLUMN "transcriptLanguage" TEXT,
  ADD COLUMN "transcriptText" TEXT,
  ADD COLUMN "transcriptConfidence" DOUBLE PRECISION,
  ADD COLUMN "transcriptAt" TIMESTAMP(3),
  ADD COLUMN "score" INTEGER,
  ADD COLUMN "scoreReasons" JSONB,
  ADD COLUMN "scoredAt" TIMESTAMP(3);

CREATE INDEX "CallLog_tenantId_score_idx" ON "CallLog"("tenantId", "score");
