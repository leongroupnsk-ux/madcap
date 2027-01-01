import { Injectable } from '@nestjs/common';
import { promoCommission, type CartLineInput } from '@aesculap/shared';
import { ProductStatsService } from '../analytics/product-stats.service';
import { PrismaService } from '../common/prisma.service';
import { StorageService } from '../common/storage.service';
import { shown } from '../promotions/price';
import { openPages, visibleWhere } from '../storefront/catalog.service';
import type { ImageSet } from '../common/image-keys';
import { PHOTOS, photosFor, thumbKey } from '../storefront/media-pick';

export type CheckedLine = {
  variantId: string;
  qty: number;
  fromCapsule: boolean;
  available: boolean;
  stock: number;
  price: number;
  oldPrice: number | null;
  /** Акция, по которой продаётся вариант, и комиссия по позиции: в акции — меньшая из своей и акционной */
  promotionId: string | null;
  commissionBp: number;
  sku: string;
  size: string;
  heightRange: string | null;
  color: string;
  weightG: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  /** onSite — у товара есть страница на сайте: у снятого с витрины её нет, но в корзине он ещё лежит */
  product: { id: string; slug: string; onSite: boolean; title: string; brand: string; image: string | null; imageKey: string | null; imageSet: ImageSet | null };
  supplier: { id: string; name: string; city: string | null };
};

/** Корзина (ТЗ §6.1): у вошедшего хранится на сервере, проверка цен и остатков — при каждом открытии. */
@Injectable()
export class CartService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly stats: ProductStatsService,
  ) {}

  async get(userId: string) {
    const rows = await this.prisma.cartItem.findMany({ where: { userId }, orderBy: { updatedAt: 'asc' } });
    return { lines: rows.map((r) => ({ variantId: r.variantId, qty: r.qty, fromCapsule: r.fromCapsule })) };
  }

  async replace(userId: string, lines: CartLineInput[]) {
    const ids = [...new Set(lines.map((l) => l.variantId))];
    const variants = await this.prisma.productVariant.findMany({ where: { id: { in: ids } }, select: { id: true, productId: true } });
    const productOf = new Map(variants.map((v) => [v.id, v.productId]));
    const merged = new Map<string, CartLineInput>();
    for (const l of lines) if (productOf.has(l.variantId)) merged.set(l.variantId, { ...l, qty: Math.min(l.qty, 99) });
    const before = await this.prisma.$transaction(async (tx) => {
      // Корзину одного покупателя пишем по очереди: две открытые вкладки отправляют одну и ту же правку одновременно
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('cart'), hashtext(${userId}))`;
      const was = await tx.cartItem.findMany({ where: { userId }, select: { variantId: true, qty: true } });
      await tx.cartItem.deleteMany({ where: { userId } });
      await tx.cartItem.createMany({ data: [...merged.values()].map((l) => ({ userId, variantId: l.variantId, qty: l.qty, fromCapsule: Boolean(l.fromCapsule) })) });
      return new Map(was.map((r) => [r.variantId, r.qty]));
    });
    // Аналитика поставщика: позиции, которых не было в корзине (или стало больше), — «добавление в корзину»
    const added = [...merged.values()].filter((l) => l.qty > (before.get(l.variantId) ?? 0)).map((l) => productOf.get(l.variantId)!);
    await this.stats.cartAdds(added, userId);
    return this.get(userId);
  }

  /** Актуальные цены и остатки; недоступные позиции помечаются, а не выбрасываются. */
  async check(lines: CartLineInput[]): Promise<CheckedLine[]> {
    const ids = [...new Set(lines.map((l) => l.variantId))].slice(0, 100);
    if (!ids.length) return [];
    const visible = new Set(
      (await this.prisma.productVariant.findMany({ where: { id: { in: ids }, product: visibleWhere() }, select: { id: true } })).map((v) => v.id),
    );
    const rows = await this.prisma.productVariant.findMany({
      where: { id: { in: ids } },
      include: {
        color: true,
        salePromotion: true,
        product: { include: { brand: true, supplier: true, media: PHOTOS } },
      },
    });
    const open = await openPages(this.prisma, rows.map((r) => r.product.slug));
    const out: CheckedLine[] = [];
    for (const l of lines) {
      const v = rows.find((r) => r.id === l.variantId);
      if (!v || out.some((o) => o.variantId === v.id)) continue;
      const photo = photosFor(v.product.media, v.colorId)[0];
      const thumb = thumbKey(photo);
      out.push({
        variantId: v.id,
        qty: l.qty,
        fromCapsule: Boolean(l.fromCapsule),
        available: visible.has(v.id) && v.available > 0,
        stock: v.available,
        ...shown(v),
        promotionId: v.salePromotionId,
        commissionBp: v.salePromotion ? promoCommission(v.product.supplier.commissionBp, v.salePromotion.commissionBp) : v.product.supplier.commissionBp,
        sku: v.sku,
        size: v.size,
        heightRange: v.heightRange,
        color: v.color.name,
        weightG: v.weightG,
        lengthMm: v.lengthMm,
        widthMm: v.widthMm,
        heightMm: v.heightMm,
        product: { id: v.product.id, slug: v.product.slug, onSite: open.has(v.product.slug), title: v.product.title, brand: v.product.brand.name, image: this.storage.publicUrl(thumb), imageKey: thumb, imageSet: this.storage.cardSet(photo?.storageKey) },
        supplier: { id: v.product.supplier.id, name: v.product.supplier.legalName, city: v.product.supplier.warehouseAddress?.split(',')[0] ?? null },
      });
    }
    return out;
  }
}
