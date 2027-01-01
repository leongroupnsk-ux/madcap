-- CreateEnum
CREATE TYPE "ReturnKind" AS ENUM ('fit', 'defect', 'wrong');

-- AlterTable
ALTER TABLE "return_requests" ADD COLUMN     "address" TEXT,
ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "disputeReason" TEXT,
ADD COLUMN     "disputedAt" TIMESTAMP(3),
ADD COLUMN     "kind" "ReturnKind" NOT NULL DEFAULT 'fit',
ADD COLUMN     "method" TEXT,
ADD COLUMN     "note" TEXT,
ADD COLUMN     "receivedAt" TIMESTAMP(3),
ADD COLUMN     "remindedAt" TIMESTAMP(3),
ADD COLUMN     "sentAt" TIMESTAMP(3),
ADD COLUMN     "trackNo" TEXT,
ADD COLUMN     "withDelivery" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "shipment_events" ADD COLUMN     "notifiedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "shipment_items" ADD COLUMN     "heightMm" INTEGER NOT NULL DEFAULT 50,
ADD COLUMN     "lengthMm" INTEGER NOT NULL DEFAULT 300,
ADD COLUMN     "widthMm" INTEGER NOT NULL DEFAULT 250;

-- AlterTable
ALTER TABLE "shipments" ADD COLUMN     "cdekRemovedAt" TIMESTAMP(3),
ADD COLUMN     "cdekReturnUuid" TEXT,
ADD COLUMN     "cdekStatus" TEXT,
ADD COLUMN     "keepUntil" TIMESTAMP(3),
ADD COLUMN     "shipBy" TIMESTAMP(3),
ADD COLUMN     "shipOverdueAt" TIMESTAMP(3),
ADD COLUMN     "shipRemindedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "suppliers" ADD COLUMN     "returnAddress" TEXT;

-- CreateIndex
CREATE INDEX "return_requests_status_createdAt_idx" ON "return_requests"("status", "createdAt");

-- CreateIndex
CREATE INDEX "shipment_events_status_notifiedAt_idx" ON "shipment_events"("status", "notifiedAt");

-- CreateIndex
CREATE UNIQUE INDEX "shipments_cdekReturnUuid_key" ON "shipments"("cdekReturnUuid");

-- О прошлых событиях писем не шлём
UPDATE "shipment_events" SET "notifiedAt" = "at";

-- Прежде «одобрен» и значило «деньги возвращаются»; теперь это согласие, а деньги — последний шаг
UPDATE "return_requests" SET "status" = 'refunded' WHERE "status" = 'approved';

-- Открытой бывает одна заявка на отправление — на любом шаге, а не только пока ждёт ответа
DROP INDEX "return_requests_one_open_per_shipment";
CREATE UNIQUE INDEX "return_requests_one_open_per_shipment" ON "return_requests" ("shipmentId") WHERE status IN ('requested', 'approved', 'sent', 'received', 'disputed');

-- «Передан в СДЭК» теперь значит «СДЭК принял посылку». Накладная без приёмки — это ещё «упакован»
UPDATE "shipments" SET "status" = 'packed' WHERE "status" = 'handed_over' AND "handedOverAt" IS NULL;
-- и событие «передан» у них было о накладной
UPDATE "shipment_events" e SET "status" = 'waybill' FROM "shipments" s
WHERE s.id = e."shipmentId" AND e."status" = 'handed_over' AND e."note" = 'Создана накладная СДЭК' AND s."handedOverAt" IS NULL;

-- Упаковка вещей из уже оформленных заказов — по карточке товара
UPDATE "shipment_items" i SET "lengthMm" = COALESCE(v."lengthMm", 300), "widthMm" = COALESCE(v."widthMm", 250), "heightMm" = COALESCE(v."heightMm", 50)
FROM "product_variants" v WHERE v.id = i."variantId";

-- Срок отгрузки подтверждённых раньше — конец второго дня после обновления по Москве: прежде его не было, и просрочкой это не считается
UPDATE "shipments" SET "shipBy" = (date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') + interval '3 days' - interval '1 second') AT TIME ZONE 'Europe/Moscow' AT TIME ZONE 'UTC' WHERE "status" IN ('confirmed', 'packed');
