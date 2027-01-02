import type { Prisma, ProductVariant } from '@prisma/client';

type Tx = Prisma.TransactionClient;

/**
 * Вещь переехала в другую карточку поставщика. Переезжает сама строка, а не её копия: с ней остаются резерв открытых
 * заказов, отказ «нет в наличии», корзины и подписки. Копия начинала бы с нуля, и проданное снова оказалось бы в продаже.
 */
export async function moveVariant(tx: Tx, id: string, productId: string, data: Prisma.ProductVariantUncheckedUpdateInput = {}): Promise<ProductVariant> {
  const moved = await tx.productVariant.update({ where: { id }, data: { ...data, productId, movedToId: null } });
  await tx.capsuleItem.updateMany({ where: { variantId: id }, data: { productId } });
  return moved;
}

type Stocked = Pick<ProductVariant, 'id' | 'stock' | 'reserved' | 'refusedStock' | 'saidStock' | 'stockAt' | 'fromFeed'>;
type StockState = Pick<Stocked, 'stock' | 'refusedStock' | 'saidStock' | 'stockAt'>;
const pick = ({ stock, refusedStock, saidStock, stockAt }: Stocked): StockState => ({ stock, refusedStock, saidStock, stockAt });
const at = (r: Stocked) => r.stockAt?.getTime() ?? 0;
/** Остаток той строки, что продавалась; отказ по второй важен, только если он свежее */
const later = (main: Stocked, other?: Stocked) => pick(other && other.refusedStock !== null && at(other) > at(main) ? other : main);
/** Меньшее из двух; отказ хоть по одной — вещи нет */
const lesser = (rows: Stocked[]): StockState => {
  const max = (list: (number | null)[]) => list.reduce((a, b) => (a === null || (b !== null && b > a) ? b : a), null);
  const refusedStock = max(rows.map((r) => r.refusedStock));
  return { stock: refusedStock === null ? Math.min(...rows.map((r) => r.stock)) : 0, refusedStock, saidStock: max(rows.map((r) => r.saidStock)), stockAt: [...rows].sort((a, b) => at(b) - at(a))[0]?.stockAt ?? null };
};

/**
 * Две строки — одна вещь на складе. Заказы, корзины и подписки from переходят к into; from удаляется.
 *
 * sold — строка, которая продавалась: остаток берём из неё. Поставщик сообщает его обеим, а отгрузки и отказы доходят
 * только до неё; в брошенном черновике и снятой карточке он и вовсе случайный. Продавались обе или ни одна — верим меньшему.
 */
export async function mergeVariants(tx: Tx, from: string, into: string, sold?: string): Promise<ProductVariant> {
  const rows = await tx.$queryRaw<Stocked[]>`
    SELECT id::text, stock, reserved, "refusedStock", "saidStock", "stockAt", "fromFeed" FROM product_variants WHERE id IN (${from}::uuid, ${into}::uuid) ORDER BY id FOR UPDATE`;
  const main = rows.find((r) => r.id === sold);
  const state = main ? later(main, rows.find((r) => r !== main)) : lesser(rows);
  await tx.shipmentItem.updateMany({ where: { variantId: from }, data: { variantId: into } });
  await tx.productVariant.update({ where: { id: into }, data: { ...state, reserved: rows.reduce((n, r) => n + r.reserved, 0), fromFeed: rows.some((r) => r.fromFeed) } });
  await tx.$executeRaw`UPDATE capsule_items SET "variantId" = ${into}::uuid, "productId" = (SELECT "productId" FROM product_variants WHERE id = ${into}::uuid) WHERE "variantId" = ${from}::uuid`;
  await tx.$executeRaw`
    UPDATE cart_items c SET "variantId" = ${into}::uuid WHERE c."variantId" = ${from}::uuid
      AND NOT EXISTS (SELECT 1 FROM cart_items x WHERE x."userId" = c."userId" AND x."variantId" = ${into}::uuid)`;
  await tx.$executeRaw`
    UPDATE restock_subscriptions s SET "variantId" = ${into}::uuid WHERE s."variantId" = ${from}::uuid
      AND NOT EXISTS (SELECT 1 FROM restock_subscriptions x WHERE x.email = s.email AND x."variantId" = ${into}::uuid)`;
  await tx.productVariant.delete({ where: { id: from } });
  return tx.productVariant.findUniqueOrThrow({ where: { id: into } });
}

/** Новая карточка вышла на витрину — вещи, которые её ждали в прежней, переходят в неё. Описание вещи — новое, остаток и резерв — прежние */
export async function settleMoves(tx: Tx, productId: string) {
  // Сначала карточки, потом вещи — как при сохранении карточки и в импорте: прежнюю могли бы сохранять в этот же миг, и каждый ждал бы другого
  await tx.$queryRaw`SELECT id FROM products WHERE id IN (SELECT "productId" FROM product_variants WHERE "movedToId" = ${productId}::uuid) ORDER BY id FOR NO KEY UPDATE`;
  await tx.$queryRaw`SELECT id FROM product_variants WHERE "movedToId" = ${productId}::uuid OR "productId" = ${productId}::uuid ORDER BY id FOR NO KEY UPDATE`;
  // Импорт мог отметить вещь, когда она уже переехала: ждать ей нечего
  await tx.productVariant.updateMany({ where: { movedToId: productId, productId }, data: { movedToId: null } });
  const waiting = await tx.productVariant.findMany({ where: { movedToId: productId }, orderBy: { id: 'asc' } });
  for (const v of waiting) {
    const draft = await tx.productVariant.findUnique({ where: { productId_sku: { productId, sku: v.sku } } });
    // Поставщик убрал вещь из новой карточки — она остаётся в прежней
    if (!draft) {
      await tx.productVariant.update({ where: { id: v.id }, data: { movedToId: null } });
      continue;
    }
    const { size, heightRange, supplierSize, colorId, price, oldPrice, weightG, lengthMm, widthMm, heightMm } = draft;
    await mergeVariants(tx, draft.id, v.id, v.id);
    await moveVariant(tx, v.id, productId, { size, heightRange, supplierSize, colorId, price, oldPrice, weightG, lengthMm, widthMm, heightMm });
  }
  await hideEmpty(tx, { id: { in: waiting.map((v) => v.productId) } });
}

/** Все вещи карточки переехали — продавать в ней нечего. Отзывы и фото остаются */
export const hideEmpty = (tx: Tx, where: Prisma.ProductWhereInput) => tx.product.updateMany({ where: { ...where, moderationStatus: 'published', variants: { none: {} } }, data: { moderationStatus: 'hidden', autoHidden: true } });

/**
 * Вещи возвращаются в карточку, которая опустела: снятую нами возвращаем на витрину, ждавшую модерации — в очередь.
 * Вызывать до переноса и в той же транзакции: после обрыва карточка уже не пустая. Ответ — вернулась ли на витрину.
 */
export async function reopenEmpty(tx: Tx, productId: string) {
  const empty = { id: productId, variants: { none: {} } };
  // Черновик, который уже отправляли, бывает только таким: очередь пустую карточку отпустила (import.service.ts)
  await tx.product.updateMany({ where: { ...empty, moderationStatus: 'draft', submittedAt: { not: null } }, data: { moderationStatus: 'pending', submittedAt: new Date() } });
  return (await tx.product.updateMany({ where: { ...empty, moderationStatus: 'hidden', autoHidden: true }, data: { moderationStatus: 'published', autoHidden: false } })).count > 0;
}
