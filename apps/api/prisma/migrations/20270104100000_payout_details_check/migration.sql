-- Новые реквизиты выплат ждут проверки отдельно: в suppliers остаётся только проверенный счёт, на него и платим
CREATE TYPE "PayoutRequestStatus" AS ENUM ('pending', 'approved', 'rejected', 'withdrawn');

CREATE TABLE "payout_requests" (
  "id" UUID NOT NULL,
  "supplierId" UUID NOT NULL,
  "status" "PayoutRequestStatus" NOT NULL DEFAULT 'pending',
  "legalName" TEXT NOT NULL,
  "inn" TEXT NOT NULL,
  "account" TEXT NOT NULL,
  "bik" TEXT NOT NULL,
  "createdById" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decidedById" UUID,
  "decidedAt" TIMESTAMP(3),
  "reason" TEXT,

  CONSTRAINT "payout_requests_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "payout_requests_supplierId_createdAt_idx" ON "payout_requests"("supplierId", "createdAt");
CREATE INDEX "payout_requests_status_createdAt_idx" ON "payout_requests"("status", "createdAt");
-- Ожидающая заявка у поставщика одна: решают всегда по последней
CREATE UNIQUE INDEX "payout_requests_one_pending_per_supplier" ON "payout_requests" ("supplierId") WHERE "status" = 'pending';
ALTER TABLE "payout_requests" ADD CONSTRAINT "payout_requests_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "suppliers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payout_requests" ADD CONSTRAINT "payout_requests_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payout_requests" ADD CONSTRAINT "payout_requests_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Реквизиты из последнего файла для банка: по оплаченному реестру файл не должен меняться вместе со счётом поставщика
ALTER TABLE "payout_registries" ADD COLUMN "sentTo" JSONB;

-- Реквизиты «на проверке» ещё никто не проверял: они становятся заявкой. Кто их прислал, знает журнал
INSERT INTO "payout_requests" ("id", "supplierId", "legalName", "inn", "account", "bik", "createdById", "createdAt")
SELECT gen_random_uuid(), s."id", s."payoutLegalName", s."payoutInn", s."payoutAccount", s."payoutBik",
  (SELECT a."actorId" FROM "audit_log" a WHERE a."entity" = 'supplier' AND a."entityId" = s."id"::text AND a."action" = 'supplier.payout_details' ORDER BY a."at" DESC LIMIT 1),
  COALESCE(s."payoutRequestedAt", s."updatedAt")
FROM "suppliers" s
WHERE s."payoutStatus" = 'in_review' AND s."payoutLegalName" IS NOT NULL AND s."payoutInn" IS NOT NULL AND s."payoutAccount" IS NOT NULL AND s."payoutBik" IS NOT NULL;
UPDATE "suppliers" SET "payoutLegalName" = NULL, "payoutInn" = NULL, "payoutAccount" = NULL, "payoutBik" = NULL, "payoutRequestedAt" = NULL WHERE "payoutStatus" = 'in_review';
-- Проверять нечего, если реквизиты так и не заполнили
UPDATE "suppliers" s SET "payoutStatus" = 'not_connected'
WHERE s."payoutStatus" = 'in_review' AND NOT EXISTS (SELECT 1 FROM "payout_requests" r WHERE r."supplierId" = s."id");
