-- Входы, открытые раньше, чем в аккаунте включили код, открыты по одному паролю. Теперь их закрывает само включение, а эти остались с прежних времён
DELETE FROM "sessions" s USING "users" u WHERE u."id" = s."userId" AND u."totpEnabledAt" IS NOT NULL AND s."createdAt" < u."totpEnabledAt";
