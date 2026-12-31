-- Остатки: stock — сколько вещей у поставщика, reserved — сколько из них в открытых заказах, available — сколько можно
-- продать. available считает сама база: разойтись с двумя первыми он не может.
ALTER TABLE "product_variants"
  ADD COLUMN "reserved" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "refusedStock" INTEGER,
  ADD COLUMN "saidStock" INTEGER,
  ADD COLUMN "supplierSize" TEXT,
  ADD COLUMN "stockAt" TIMESTAMP(3),
  ADD COLUMN "fromFeed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "movedToId" UUID;
ALTER TABLE "products" ADD COLUMN "autoHidden" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "product_variants_movedToId_idx" ON "product_variants"("movedToId");
ALTER TABLE "product_variants" ADD CONSTRAINT "product_variants_movedToId_fkey" FOREIGN KEY ("movedToId") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
UPDATE "product_variants" v SET "fromFeed" = true FROM "products" p WHERE p."id" = v."productId" AND p."source" = 'yml';

ALTER TABLE "shipments" ADD COLUMN "handedOverAt" TIMESTAMP(3);
-- Отгружено — когда посылку принял СДЭК. Накладная (handed_over) ещё ни о чём не говорит: коробка может быть на складе
UPDATE "shipments" s SET "handedOverAt" = e."at"
FROM (SELECT "shipmentId", MIN("at") AS "at" FROM "shipment_events" WHERE "status" IN ('in_transit', 'ready_for_pickup', 'delivered') GROUP BY 1) e
WHERE e."shipmentId" = s."id" AND s."status" NOT IN ('awaiting_payment', 'new', 'confirmed', 'packed', 'handed_over');

-- Раньше заказ сразу вычитался из stock. Возвращаем вещи открытых заказов поставщику и записываем их в резерв.
-- Но загрузка файла, фида или остатков по API после заказа записала полный остаток, стерев этот вычет: такие заказы
-- идут только в резерв, иначе проданное снова оказалось бы в продаже. Файл и фид меняли только товары с внешним кодом;
-- по каким SKU приходили остатки в API, журнал не хранит, поэтому считаем, что по всем
UPDATE "product_variants" v SET "stock" = GREATEST(v."stock", 0) + o."taken", "reserved" = o."qty"
FROM (
  SELECT i."variantId", SUM(i."qty")::int AS "qty", COALESCE(SUM(i."qty") FILTER (WHERE s."createdAt" > COALESCE(GREATEST(r."api", CASE WHEN p."externalId" IS NOT NULL THEN r."import" END), '-infinity')), 0)::int AS "taken"
  FROM "shipment_items" i JOIN "shipments" s ON s."id" = i."shipmentId"
  JOIN "product_variants" pv ON pv."id" = i."variantId" JOIN "products" p ON p."id" = pv."productId"
  LEFT JOIN (
    SELECT "supplierId", MAX("import") AS "import", MAX("api") AS "api" FROM (
      SELECT "supplierId"::text, "appliedAt" AS "import", NULL::timestamp AS "api" FROM "import_jobs" WHERE "status" = 'applied'
      UNION ALL
      SELECT "data"->>'supplierId', NULL, "at" FROM "audit_log" WHERE "action" = 'partner.stock'
    ) a GROUP BY 1
  ) r ON r."supplierId" = s."supplierId"::text
  WHERE i."variantId" IS NOT NULL AND s."status" IN ('awaiting_payment', 'new', 'confirmed', 'packed', 'handed_over')
  GROUP BY 1
) o
WHERE o."variantId" = v."id";

ALTER TABLE "product_variants" ADD COLUMN "available" INTEGER NOT NULL GENERATED ALWAYS AS (GREATEST("stock" - "reserved", 0)) STORED;

-- Прежние размеры и ростовки — в написании справочника
UPDATE "product_variants" SET "heightRange" = regexp_replace("heightRange", '\s*[-—]\s*', '–', 'g') WHERE "heightRange" ~ '[-—]';
UPDATE "product_variants" SET "size" = upper("size") WHERE "size" ~* '^(xs|s|m|l|xl|xxl|xxxl)$' AND "size" <> upper("size");
UPDATE "product_variants" SET "size" = 'единый' WHERE lower("size") IN ('one', 'one size', 'единый', 'универсальный', 'без размера');

-- «48» в одежде — это L; как писал поставщик, остаётся в supplierSize
UPDATE "product_variants" v SET "supplierSize" = v."size", "size" = m."size"
FROM "products" p JOIN "categories" c ON c."id" = p."categoryId",
  (VALUES ('40', 'XXS'), ('42', 'XS'), ('44', 'S'), ('46', 'M'), ('48', 'L'), ('50', 'XL'), ('52', 'XXL'), ('54', 'XXXL'), ('56', '4XL'), ('58', '5XL'), ('60', '6XL')) m("ru", "size")
WHERE p."id" = v."productId" AND v."size" = m."ru" AND c."slot" IS DISTINCT FROM 'shoes' AND c."slot" IS DISTINCT FROM 'accessory';

-- Вес и габариты посылки, если поставщик их не указал; пусто — значения из кода (packages/shared, defaultPack)
ALTER TABLE "categories"
  ADD COLUMN "weightG" INTEGER,
  ADD COLUMN "lengthMm" INTEGER,
  ADD COLUMN "widthMm" INTEGER,
  ADD COLUMN "heightMm" INTEGER;

ALTER TABLE "import_jobs"
  ADD COLUMN "warningRows" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "skippedRows" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "summary" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "report" JSONB,
  ADD COLUMN "photoErrors" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "unknown" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "holdReason" TEXT,
  ADD COLUMN "holdKind" TEXT,
  ADD COLUMN "dataAt" TIMESTAMP(3);

CREATE TYPE "MappingKind" AS ENUM ('category', 'color', 'size', 'height');

CREATE TABLE "supplier_mappings" (
  "id" UUID NOT NULL,
  "supplierId" UUID NOT NULL,
  "kind" "MappingKind" NOT NULL,
  "key" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "categoryId" UUID,
  "colorId" UUID,
  "value" TEXT,
  "skip" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "supplier_mappings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "supplier_mappings_supplierId_kind_key_key" ON "supplier_mappings"("supplierId", "kind", "key");
ALTER TABLE "supplier_mappings" ADD CONSTRAINT "supplier_mappings_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "suppliers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "supplier_mappings" ADD CONSTRAINT "supplier_mappings_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "supplier_mappings" ADD CONSTRAINT "supplier_mappings_colorId_fkey" FOREIGN KEY ("colorId") REFERENCES "colors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Цвета, без которых не обходится ни один фид медицинской одежды. Только в уже заполненный справочник: новый заполнит seed
INSERT INTO "colors" ("id", "name", "hex", "colorFamily")
SELECT gen_random_uuid(), c."name", c."hex", c."family"
FROM (VALUES
  ('Чёрный', '#1E1E1E', 'neutral-dark'), ('Синий', '#2F5DAA', 'blue'), ('Васильковый', '#4A6FD4', 'blue'), ('Зелёный', '#3E8E5A', 'green'),
  ('Изумрудный', '#0F6B57', 'green'), ('Бежевый', '#D9C6AC', 'neutral-light'), ('Розовый', '#E8A6B8', 'purple'), ('Красный', '#C62F35', 'warm'),
  ('Бордовый', '#6E1F32', 'warm'), ('Фиолетовый', '#6A4C93', 'purple'), ('Коричневый', '#6B4A34', 'warm'), ('Оранжевый', '#E9824A', 'warm'), ('Жёлтый', '#EBC24B', 'warm')
) c("name", "hex", "family")
WHERE EXISTS (SELECT 1 FROM "colors")
ON CONFLICT ("name") DO NOTHING;

-- Одна ссылка — одно фото товара: два синка подряд скачивали бы его дважды. Файлы прежних повторов не удаляем
UPDATE "product_media" m SET "sourceUrl" = NULL
WHERE m."sourceUrl" IS NOT NULL AND EXISTS (SELECT 1 FROM "product_media" f WHERE f."productId" = m."productId" AND f."sourceUrl" = m."sourceUrl" AND (f."createdAt", f."id") < (m."createdAt", m."id"));
CREATE UNIQUE INDEX "product_media_productId_sourceUrl_key" ON "product_media"("productId", "sourceUrl");
