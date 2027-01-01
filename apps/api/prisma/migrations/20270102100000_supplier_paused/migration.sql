-- Новое значение — отдельной миграцией: PostgreSQL не даёт использовать его в той же транзакции, где оно добавлено
ALTER TYPE "SupplierStatus" ADD VALUE 'paused' BEFORE 'blocked';
