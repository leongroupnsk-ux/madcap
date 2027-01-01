-- AlterTable
ALTER TABLE "shipment_events" ADD COLUMN     "bySupport" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "returnId" UUID;

-- AlterTable
ALTER TABLE "shipments" ADD COLUMN     "transitDays" INTEGER;

-- AddForeignKey
ALTER TABLE "shipment_events" ADD CONSTRAINT "shipment_events_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "return_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;
