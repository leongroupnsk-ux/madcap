-- Новые значения — отдельной миграцией: PostgreSQL не даёт использовать их в той же транзакции, где они добавлены
ALTER TYPE "ReturnStatus" ADD VALUE 'sent';
ALTER TYPE "ReturnStatus" ADD VALUE 'received';
ALTER TYPE "ReturnStatus" ADD VALUE 'refunded';
ALTER TYPE "ReturnStatus" ADD VALUE 'disputed';
ALTER TYPE "ReturnStatus" ADD VALUE 'cancelled';

ALTER TYPE "ShipmentStatus" ADD VALUE 'returning';
ALTER TYPE "ShipmentStatus" ADD VALUE 'returned';
ALTER TYPE "ShipmentStatus" ADD VALUE 'lost';
