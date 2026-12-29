-- Возвраты денег: решение записывается вместе со сменой статуса, отправка в платёжку повторяется до ответа.
ALTER TABLE "refunds"
  ADD COLUMN "paymentId" TEXT,
  ADD COLUMN "request" JSONB,
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "generation" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "firstAttemptAt" TIMESTAMP(3),
  ADD COLUMN "nextAttemptAt" TIMESTAMP(3),
  ADD COLUMN "lastError" TEXT;

UPDATE "refunds" r
SET "paymentId" = CASE WHEN r."idempotenceKey" LIKE 'dup:%' THEN substring(r."idempotenceKey" FROM 5) ELSE o."paymentId" END
FROM "orders" o
WHERE o."id" = r."orderId";

-- Возвраты, которые платёжка приняла, но ещё не завершила: их итог теперь перечитывается
UPDATE "refunds" SET "nextAttemptAt" = now() WHERE "status" = 'pending' AND "providerRefundId" IS NOT NULL;

CREATE INDEX "refunds_status_nextAttemptAt_idx" ON "refunds"("status", "nextAttemptAt");
CREATE INDEX "refunds_orderId_idx" ON "refunds"("orderId");
CREATE INDEX "refunds_shipmentId_idx" ON "refunds"("shipmentId");

-- Уведомления об оплате: старым заказам их не повторяем
ALTER TABLE "orders" ADD COLUMN "paidNotifiedAt" TIMESTAMP(3);
UPDATE "orders" SET "paidNotifiedAt" = "paidAt" WHERE "paidAt" IS NOT NULL;

ALTER TABLE "shipments" ADD COLUMN "waybillAskedAt" TIMESTAMP(3);
ALTER TABLE "import_jobs" ADD COLUMN "stepAt" TIMESTAMP(3);
