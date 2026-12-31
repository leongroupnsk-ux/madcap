-- Дресс-код: кто выбирает цвет формы и какие цвета задала клиника. Прежний столбец был свободным текстом и не заполнялся
ALTER TABLE "buyer_profiles" ADD COLUMN "dressColorIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];
UPDATE "buyer_profiles" SET "dressCode" = NULL WHERE "dressCode" IS NOT NULL;

ALTER TABLE "capsules" ADD COLUMN "engine" INTEGER NOT NULL DEFAULT 1, ADD COLUMN "notice" TEXT;
ALTER TABLE "capsule_items" ADD COLUMN "pinnedFor" TEXT, ADD COLUMN "gap" TEXT;
CREATE INDEX "capsule_items_variantId_idx" ON "capsule_items"("variantId");
CREATE INDEX "capsule_items_productId_idx" ON "capsule_items"("productId");

-- Костюм и платье закрывают и верх, и низ; шапочка не делит место с бейджем; жилет и толстовку надевают поверх топа, а не
-- вместо него. Меняем только разделы, которым владелец не назначил другое место сам
UPDATE "categories" SET "slot" = 'suit' WHERE "slug" = 'kostyumy' AND "slot" IS NULL;
UPDATE "categories" SET "slot" = 'dress' WHERE "slug" = 'platya-sarafany' AND "slot" = 'pants';
UPDATE "categories" SET "slot" = 'headwear' WHERE "slug" = 'golovnye-ubory' AND "slot" = 'accessory';
UPDATE "categories" SET "slot" = NULL WHERE "slug" IN ('tolstovki', 'zhilety') AND "slot" = 'top';
-- Шапочка — тем, кто её носит на работе. Специальности со своим составом не трогаем
UPDATE "specialties" SET "rules" = '{"slots": ["top", "pants", "gown", "shoes", "headwear", "accessory"]}'::jsonb
WHERE "slug" IN ('hirurg', 'anesteziolog', 'operatsionnaya-medsestra', 'sanitar', 'laborant', 'stomatolog-terapevt', 'stomatolog-hirurg', 'assistent')
  AND ("rules" IS NULL OR "rules" = '{}'::jsonb);
