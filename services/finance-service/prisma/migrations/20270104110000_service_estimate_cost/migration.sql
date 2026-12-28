-- Never infer historical costs from today's catalogue or an incomplete margin.
ALTER TABLE "ServiceEstimate" ADD COLUMN "costSnapshot" JSONB;
