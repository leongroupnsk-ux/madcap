import { clothesChart, normalizeVariant, sizeKind } from '@aesculap/shared';
import type { PrismaClient } from '@prisma/client';

export type SizesBackfill = { checked: number; changed: number; unknown: { sku: string; product: string; size: string; heightRange: string | null }[] };

/**
 * Размеры и ростовки, записанные до появления справочника («48-50», «2XL», «рост 170»), — в его написании.
 * Уже приведённые к нему не трогаем; исключение — размеры, которые миграция перевела числом по общей таблице:
 * у бренда может быть своя. Повторный запуск ничего не меняет.
 */
export async function backfillSizes(prisma: PrismaClient, dryRun = false): Promise<SizesBackfill> {
  const out: SizesBackfill = { checked: 0, changed: 0, unknown: [] };
  let after: string | undefined;
  for (;;) {
    const rows = await prisma.productVariant.findMany({
      where: { ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: 'asc' },
      take: 500,
      select: { id: true, sku: true, size: true, heightRange: true, supplierSize: true, product: { select: { title: true, category: { select: { slot: true, name: true } }, brand: { select: { sizeChart: true } } } } },
    });
    if (!rows.length) return out;
    after = rows.at(-1)!.id;
    for (const v of rows) {
      const byNumber = /^\d+$/.test(v.supplierSize ?? '');
      if (v.supplierSize && !byNumber) continue;
      out.checked++;
      const opts = { ...sizeKind(v.product.category.slot, `${v.product.category.name} ${v.product.title}`), chart: clothesChart(v.product.brand.sizeChart) };
      const n = normalizeVariant(v.supplierSize ?? v.size, v.heightRange, opts);
      if ('error' in n) {
        // Число, которое поставщик сопоставил сам, справочник может и не знать — это не ошибка
        if (!byNumber) out.unknown.push({ sku: v.sku, product: v.product.title, size: v.size, heightRange: v.heightRange });
        continue;
      }
      if (n.size === v.size && n.heightRange === v.heightRange) continue;
      out.changed++;
      if (!dryRun) await prisma.productVariant.update({ where: { id: v.id }, data: n });
    }
  }
}
