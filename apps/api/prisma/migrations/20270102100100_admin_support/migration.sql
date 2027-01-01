-- AlterTable
ALTER TABLE "shipments" ADD COLUMN     "vatCode" INTEGER;

-- AlterTable
ALTER TABLE "suppliers" ADD COLUMN     "statusAt" TIMESTAMP(3),
ADD COLUMN     "statusReason" TEXT;

-- CreateTable
CREATE TABLE "order_notes" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "authorId" UUID,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_signals" (
    "id" UUID NOT NULL,
    "event" TEXT NOT NULL,
    "until" TIMESTAMP(3) NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL DEFAULT '',
    "link" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentTo" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "staff_signals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_notification_settings" (
    "userId" UUID NOT NULL,
    "mutedEvents" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_notification_settings_pkey" PRIMARY KEY ("userId")
);

-- CreateIndex
CREATE INDEX "order_notes_orderId_createdAt_idx" ON "order_notes"("orderId", "createdAt");

-- CreateIndex
CREATE INDEX "staff_signals_sentAt_idx" ON "staff_signals"("sentAt");

-- CreateIndex
CREATE UNIQUE INDEX "staff_signals_event_until_key" ON "staff_signals"("event", "until");

-- CreateIndex
CREATE INDEX "products_moderationStatus_submittedAt_idx" ON "products"("moderationStatus", "submittedAt");

-- AddForeignKey
ALTER TABLE "order_notes" ADD CONSTRAINT "order_notes_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_notes" ADD CONSTRAINT "order_notes_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_notification_settings" ADD CONSTRAINT "staff_notification_settings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Ставку НДС теперь можно менять: у прежних заказов запоминаем ту, с которой выданы их чеки
UPDATE "shipments" s SET "vatCode" = p."vatCode" FROM "suppliers" p WHERE p.id = s."supplierId";
