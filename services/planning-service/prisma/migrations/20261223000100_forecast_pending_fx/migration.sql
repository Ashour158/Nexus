ALTER TABLE "DealForecastState"
  ADD COLUMN "pendingCurrency" TEXT,
  ADD COLUMN "pendingAmount" DECIMAL(24,6),
  ADD CONSTRAINT "pending_fx_pair" CHECK (("pendingCurrency" IS NULL) = ("pendingAmount" IS NULL));
CREATE INDEX "forecast_pending_fx" ON "DealForecastState" ("tenantId", "period") WHERE "pendingCurrency" IS NOT NULL;
