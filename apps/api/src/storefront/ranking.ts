import type { PrismaService } from '../common/prisma.service';

const DAY = 86_400_000;
/** Номер суток: популярность и возраст товаров считаются раз в сутки — порядок не меняется, пока покупатель листает страницы */
export const rankingDay = (now = Date.now()) => Math.floor(now / DAY);

/**
 * Популярность товара за 90 дней — одно число на товар:
 *   (проданные штуки × 10 + избранное × 3 + добавления в корзину × 2 + просмотры × 0,1) × оценка,
 * где оценка — от 0,7 (одни единицы) до 1,1 (одни пятёрки), без отзывов — 1. Продажа — оплаченное отправление, кроме
 * отменённых, отклонённых и вернувшихся; возвращённые вещи вычитаются. Покупки и избранное сотрудников самого поставщика
 * не считаются, их просмотры и корзины не попадают уже в счётчики (ProductStatsService).
 */
export async function popularity(prisma: PrismaService): Promise<Record<string, number>> {
  const rows = await prisma.$queryRaw<{ id: string; n: number }[]>`
    WITH sold AS (
      SELECT p.id, sum(i.qty - i."returnedQty") AS n
      FROM shipments s
      JOIN orders o ON o.id = s."orderId"
      JOIN shipment_items i ON i."shipmentId" = s.id
      JOIN product_variants v ON v.id = i."variantId"
      JOIN products p ON p.id = v."productId"
      WHERE s."paidAt" > now() - interval '90 days' AND s.status NOT IN ('awaiting_payment', 'cancelled', 'rejected', 'returning', 'returned')
        AND NOT EXISTS (SELECT 1 FROM supplier_members m WHERE m."userId" = o."userId" AND m."supplierId" = p."supplierId")
      GROUP BY p.id
    ), liked AS (
      SELECT p.id, count(*) AS n
      FROM favorites f
      JOIN products p ON p.id = f."productId"
      WHERE f."createdAt" > now() - interval '90 days' AND NOT EXISTS (SELECT 1 FROM supplier_members m WHERE m."userId" = f."userId" AND m."supplierId" = p."supplierId")
      GROUP BY p.id
    ), seen AS (
      SELECT "productId" AS id, sum(views) AS views, sum("cartAdds") AS carts FROM product_daily_stats WHERE day > now() - interval '90 days' GROUP BY 1
    ), rated AS (
      SELECT "productId" AS id, avg(rating) AS avg FROM reviews WHERE status = 'approved' GROUP BY 1
    )
    SELECT * FROM (
      SELECT p.id, ((COALESCE(sold.n, 0) * 10 + COALESCE(liked.n, 0) * 3 + COALESCE(seen.carts, 0) * 2 + COALESCE(seen.views, 0) * 0.1) * (1 + (COALESCE(rated.avg, 4) - 4) / 10))::float8 AS n
      FROM products p
      LEFT JOIN sold USING (id) LEFT JOIN liked USING (id) LEFT JOIN seen USING (id) LEFT JOIN rated USING (id)
      WHERE p."moderationStatus" = 'published'
    ) t WHERE n > 0`;
  return Object.fromEntries(rows.map((r) => [r.id, r.n]));
}

/**
 * Общий порядок «Рекомендуемых»: популярность и свежесть вместе. Логарифм — чтобы один хит не обгонял всех навсегда;
 * новинка начинает наравне с товаром, у которого около двух продаж, и за месяц теряет две трети этой форы.
 * Возраст — в целых днях (rankingDay).
 */
export function recommendedScore(popular: number, publishedAt: Date | null, now = Date.now()): number {
  const days = publishedAt ? Math.max(0, rankingDay(now) - rankingDay(publishedAt.getTime())) : Infinity;
  return Math.log1p(popular) + 3 * Math.exp(-days / 30);
}

/** Место в общем порядке; rank — насколько товар отвечает запросу, меньше — точнее (без поиска у всех 0) */
export type Place = { id: string; supplier: string; rank: number };

/**
 * Порядок для покупателя: сначала точнее отвечающие запросу, среди них — подходящие по анкете (fits), дальше — как в общем
 * порядке. Товары одного поставщика стоят не больше двух подряд, пока в этой группе есть чужие: лишние ждут следующего чужого.
 */
export function arrange(places: Place[], fits: Set<string> | null = null): string[] {
  const groups = new Map<number, Place[]>();
  for (const p of places) {
    const key = p.rank * 2 + (fits && !fits.has(p.id) ? 1 : 0);
    const group = groups.get(key);
    if (group) group.push(p);
    else groups.set(key, [p]);
  }
  const out: Place[] = [];
  const enough = (p: Place) => out.length > 1 && out.at(-1)!.supplier === p.supplier && out.at(-2)!.supplier === p.supplier;
  for (const [, group] of [...groups].sort(([a], [b]) => a - b)) {
    // Ждут всегда товары одного поставщика: как только встал чужой, они идут раньше следующих
    const waiting: Place[] = [];
    let next = 0;
    for (const p of group) {
      if (enough(p)) {
        waiting.push(p);
        continue;
      }
      out.push(p);
      while (next < waiting.length && !enough(waiting[next])) out.push(waiting[next++]);
    }
    out.push(...waiting.slice(next));
  }
  return out.map((p) => p.id);
}
