import { Injectable, NotFoundException } from '@nestjs/common';
import { MODERATION_PAGE, sizeSpan, toRubles, type ModerationQuery } from '@aesculap/shared';
import { Prisma, type ProductRevision } from '@prisma/client';
import { CARD_WIDTHS, thumbOf, variantKey } from '../common/image-keys';
import { JobsService } from '../common/jobs.service';
import { PrismaService } from '../common/prisma.service';
import { StorageService } from '../common/storage.service';
import { WAITING } from '../common/waiting';
import { MediaService } from './media.service';
import { LIVE, PENDING_REVISION, gapTexts, notShown, photosIn, sentBefore, takenDown, versionOf } from './moderation-rules';
import { pickText, type RevisionData } from './products.service';

const HOUR = 3_600_000;
/** Сколько описания видно в списке: остальное — в карточке */
const INTRO = 400;

const ROW = {
  supplier: { select: { legalName: true, status: true, payoutStatus: true } },
  brand: { select: { name: true } },
  category: { select: { name: true, parent: { select: { name: true } } } },
  specialties: { select: { specialtyId: true } },
  media: { orderBy: [{ isMain: 'desc' }, { position: 'asc' }] },
  variants: { select: { size: true, price: true, oldPrice: true, available: true, color: { select: { name: true } } } },
} satisfies Prisma.ProductInclude;
type Row = Prisma.ProductGetPayload<{ include: typeof ROW }>;

/** Есть ли у товара страница на сайте (правило — listedWhere). Остаток не важен: раскупленный товар покупатель тоже может открыть, а совсем без вариантов — нет */
const onSite = (p: { moderationStatus: string; supplier: Row['supplier']; variants: unknown[] }) => p.moderationStatus === 'published' && p.variants.length > 0 && !notShown('Товар', { supplier: p.supplier, stocked: true });

type Names = { brands: Map<string, string>; categories: Map<string, string>; specialties: Map<string, string> };
type Past = { takedown: boolean; reason: string; at: Date };
export type Change = { field: string; before: string; after: string };

const GENDER = { female: 'Женский', male: 'Мужской', unisex: 'Унисекс' } as const;
const TEXTS = [['fabric', 'Состав'], ['treatment', 'Обработка'], ['washing', 'Стирка']] as const;

/** Поиск модератора: название, артикул или ссылка на страницу товара, скопированная с сайта */
function found(q: string): Prisma.ProductWhereInput {
  if (!q) return {};
  const slug = /\/product\/([\w-]+)/.exec(q)?.[1];
  if (slug) return { slug };
  return { OR: [{ title: { contains: q, mode: 'insensitive' } }, { variants: { some: { sku: { contains: q, mode: 'insensitive' } } } }] };
}

/** Что видит модератор (ТЗ §8): очередь новых товаров и правок, товары на витрине и карточка товара */
@Injectable()
export class ModerationQueueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    private readonly storage: StorageService,
    private readonly jobs: JobsService,
  ) {}

  /** Страница очереди: всё, что нужно для решения, не открывая карточку. Запросов к базе столько же и на три товара, и на сотню */
  async list(q: ModerationQuery) {
    const where: Prisma.ProductWhereInput = { AND: [q.tab === 'new' ? WAITING.product : { moderationStatus: { in: LIVE } }, q.supplierId ? { supplierId: q.supplierId } : {}, found(q.q)] };
    const before = q.wait ? new Date(Date.now() - q.wait * HOUR) : null;
    const [news, revisions, live, suppliers] = await Promise.all([
      this.prisma.product.count({ where: WAITING.product }),
      this.prisma.productRevision.count({ where: WAITING.revision }),
      this.prisma.product.count({ where: { moderationStatus: { in: LIVE } } }),
      this.suppliers(q),
    ]);
    const page = await (q.tab === 'revisions' ? this.revisions(where, before, q.page) : this.products(q.tab, where, before, q.page));
    return { counts: { new: news, revisions, live }, suppliers, ...page };
  }

  /** Поставщики вкладки и сколько у каждого; выбранный — всегда, даже когда его товары разобраны */
  private async suppliers({ tab, supplierId }: ModerationQuery) {
    const rows =
      tab === 'revisions'
        ? await this.prisma.$queryRaw<{ id: string; n: number }[]>`
            SELECT p."supplierId"::text AS id, COUNT(*)::int AS n FROM product_revisions r JOIN products p ON p.id = r."productId"
            WHERE r.status = 'pending' AND p."moderationStatus" IN ('published', 'hidden') GROUP BY 1`
        : (await this.prisma.product.groupBy({ by: ['supplierId'], where: tab === 'new' ? WAITING.product : { moderationStatus: { in: LIVE } }, _count: { _all: true } })).map((r) => ({ id: r.supplierId, n: r._count._all }));
    const count = new Map(rows.map((r) => [r.id, r.n]));
    const names = await this.prisma.supplier.findMany({ where: { id: { in: [...count.keys(), ...(supplierId ? [supplierId] : [])] } }, select: { id: true, legalName: true }, orderBy: { legalName: 'asc' } });
    return names.map((s) => ({ id: s.id, name: s.legalName, count: count.get(s.id) ?? 0 }));
  }

  private async products(tab: 'new' | 'live', where: Prisma.ProductWhereInput, before: Date | null, asked: number) {
    if (tab === 'new' && before) where = { AND: [where, sentBefore(before)] };
    const total = await this.prisma.product.count({ where });
    const at = place(total, asked);
    const rows = await this.prisma.product.findMany({ where, include: ROW, orderBy: tab === 'new' ? [{ submittedAt: 'asc' }, { id: 'asc' }] : [{ publishedAt: 'desc' }, { id: 'asc' }], ...at.slice });
    const [loading, past] = await Promise.all([tab === 'new' ? this.photosLoading(rows) : null, this.past(rows.map((r) => r.id))]);
    return {
      ...at.view,
      items: rows.map((p) => ({
        ...this.item(p, tab === 'live' ? p.media.filter((m) => m.approved) : p.media, p.description, past.get(p.id), loading?.has(p.id)),
        id: p.id,
        since: (tab === 'new' ? p.submittedAt : p.publishedAt) ?? p.updatedAt,
        version: versionOf(p),
        changes: [] as Change[],
      })),
    };
  }

  private async revisions(product: Prisma.ProductWhereInput, before: Date | null, asked: number) {
    const where: Prisma.ProductRevisionWhereInput = { status: 'pending', product, ...(before ? { createdAt: { lt: before } } : {}) };
    const total = await this.prisma.productRevision.count({ where });
    const at = place(total, asked);
    const rows = await this.prisma.productRevision.findMany({ where, include: { product: { include: ROW } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], ...at.slice });
    const [names, past] = await Promise.all([this.names(rows), this.past(rows.map((r) => r.productId))]);
    return {
      ...at.view,
      items: rows.map((r) => {
        const data = r.data as unknown as RevisionData;
        const byId = new Map(r.product.media.map((m) => [m.id, m]));
        const media = [...data.media.order].sort((a, b) => Number(b === data.media.mainId) - Number(a === data.media.mainId)).flatMap((id) => byId.get(id) ?? []);
        return { ...this.item({ ...r.product, title: data.title }, media, data.description, past.get(r.productId)), id: r.id, since: r.createdAt, version: undefined, changes: changesOf(r.product, data, media, names) };
      }),
    };
  }

  /** Названия того, что поставщик выбрал в правках: в самой правке только номера */
  private async names(revisions: ProductRevision[]): Promise<Names> {
    const data = revisions.map((r) => r.data as unknown as RevisionData);
    const pick = { select: { id: true, name: true } };
    const [brands, categories, specialties] = await Promise.all([
      this.prisma.brand.findMany({ where: { id: { in: data.map((d) => d.brandId) } }, ...pick }),
      this.prisma.category.findMany({ where: { id: { in: data.map((d) => d.categoryId) } }, ...pick }),
      data.length ? this.prisma.specialty.findMany(pick) : [],
    ]);
    const map = (rows: { id: string; name: string }[]) => new Map(rows.map((r) => [r.id, r.name]));
    return { brands: map(brands), categories: map(categories), specialties: map(specialties) };
  }

  private item(p: Row, media: Row['media'], description: string | null, past: Past | undefined, loading = false) {
    const prices = p.variants.map((v) => v.price);
    const old = p.variants.flatMap((v) => v.oldPrice ?? []);
    const stock = p.variants.reduce((n, v) => n + v.available, 0);
    return {
      productId: p.id,
      slug: p.slug,
      status: p.moderationStatus,
      onSite: onSite(p),
      title: p.title,
      brand: p.brand.name,
      category: [p.category.parent?.name, p.category.name].filter(Boolean).join(' → '),
      gender: GENDER[p.gender],
      premium: p.premium,
      source: p.source,
      priceFrom: prices.length ? Math.min(...prices) : null,
      priceTo: prices.length ? Math.max(...prices) : null,
      oldPrice: old.length ? Math.max(...old) : null,
      colors: [...new Set(p.variants.map((v) => v.color.name))],
      sizes: sizeSpan(p.variants.map((v) => v.size)),
      stock,
      fabric: p.fabric,
      intro: description && description.length > INTRO ? `${description.slice(0, INTRO).trimEnd()}…` : description,
      photos: media.filter((m) => m.type === 'photo').map((m) => ({ url: this.small(m.storageKey), isNew: p.moderationStatus !== 'pending' && !m.approved })),
      videos: media.filter((m) => m.type === 'video').length,
      supplier: { id: p.supplierId, name: p.supplier.legalName, status: p.supplier.status, payouts: p.supplier.payoutStatus === 'active' },
      /** Из-за чего пачкой не опубликуем */
      missing: gapTexts({ photos: photosIn(media), variants: p.variants, description }, loading),
      notes: [...(p.fabric?.trim() ? [] : ['Нет состава']), ...(p.variants.length && !stock ? ['Остаток 0'] : [])],
      past: past ?? null,
    };
  }

  /** Готовая копия для карточки: сотня товаров с оригиналами фото загружалась бы минутами */
  private small(key: string) {
    return this.storage.publicUrl(key.endsWith('.webp') ? variantKey(thumbOf(key), CARD_WIDTHS[0]) : key);
  }

  /** Последний отказ или снятие с витрины: при повторной отправке причина в самой карточке стирается */
  private async past(productIds: string[]) {
    const rows = await this.prisma.auditLog.findMany({
      where: { entity: 'product', entityId: { in: productIds }, action: { in: ['moderation.product.takedown', 'moderation.product.reject'] } },
      orderBy: { at: 'desc' },
      distinct: ['entityId'],
      select: { entityId: true, action: true, data: true, at: true },
    });
    return new Map(rows.map((r): [string, Past] => [r.entityId!, { takedown: r.action === 'moderation.product.takedown', reason: (r.data as { reason?: string } | null)?.reason ?? '', at: r.at }]));
  }

  /** Товары, чьи фото ещё скачиваются из файла или фида; одобрить такой — потерять остальные фото. null — очередь не отвечает */
  async photosLoading(products: { source: string }[]): Promise<Set<string> | null> {
    if (!products.some((p) => p.source !== 'manual')) return new Set();
    const jobs = await this.jobs.unfinished('import:photo');
    // Без очереди (JOBS_INLINE) фото скачаны до ответа на импорт
    if (!jobs) return this.jobs.inline ? new Set() : null;
    return new Set(jobs.map((d) => (d as { productId: string }).productId));
  }

  /** Сколько отправлений с этими товарами ещё у поставщиков: снятие с витрины их не отменяет. Ключ — поставщик */
  async openShipments(productIds: string[]) {
    const rows = await this.prisma.$queryRaw<{ id: string; n: number }[]>`
      SELECT s."supplierId"::text AS id, COUNT(DISTINCT s.id)::int AS n
      FROM shipments s JOIN shipment_items i ON i."shipmentId" = s.id JOIN product_variants v ON v.id = i."variantId"
      WHERE v."productId" = ANY(${productIds}::uuid[]) AND s.status IN ('new', 'confirmed', 'packed') GROUP BY 1`;
    return new Map(rows.map((r) => [r.id, r.n]));
  }

  /** Карточка для модератора: живая версия и (если есть) предлагаемая ревизия. */
  async details(productId: string) {
    const p = await this.prisma.product.findUnique({
      where: { id: productId },
      include: {
        supplier: { select: { legalName: true, inn: true, status: true, payoutStatus: true } },
        brand: true,
        category: true,
        specialties: { include: { specialty: true } },
        variants: { include: { color: true }, orderBy: { sku: 'asc' } },
        media: { orderBy: { position: 'asc' } },
        revisions: { where: PENDING_REVISION, take: 1 },
      },
    });
    if (!p) throw new NotFoundException();
    const rev = p.revisions[0];
    const data = rev?.data as unknown as RevisionData | undefined;
    const [names, past, loading] = await Promise.all([this.names(rev ? [rev] : []), this.past([p.id]), p.moderationStatus === 'pending' ? this.photosLoading([p]) : null]);
    const mediaById = new Map(p.media.map((m) => [m.id, m]));
    const shown = data ? data.media.order.flatMap((id) => mediaById.get(id) ?? []) : p.media;
    return {
      id: p.id,
      slug: p.slug,
      status: p.moderationStatus,
      onSite: onSite(p),
      takenDown: takenDown(p),
      rejectReason: p.rejectReason,
      version: versionOf(p),
      supplier: { legalName: p.supplier.legalName, inn: p.supplier.inn, status: p.supplier.status, payouts: p.supplier.payoutStatus === 'active' },
      missing: gapTexts({ photos: photosIn(shown), variants: p.variants, description: data ? data.description : p.description }, loading?.has(p.id)),
      past: past.get(p.id) ?? null,
      live: {
        ...pickText(p),
        brand: p.brand.name,
        category: p.category.name,
        specialties: p.specialties.map((s) => s.specialty.name),
        media: p.media.filter((m) => !LIVE.includes(p.moderationStatus) || m.approved).map((m) => this.media.view(m)),
      },
      revision: data
        ? {
            id: rev!.id,
            createdAt: rev!.createdAt,
            ...pickText(data),
            brand: names.brands.get(data.brandId) ?? '—',
            category: names.categories.get(data.categoryId) ?? '—',
            specialties: data.specialtyIds.flatMap((id) => names.specialties.get(id) ?? []),
            media: shown.map((m) => ({ ...this.media.view(m), isMain: m.id === data.media.mainId })),
            removedMedia: data.media.removed.map((id) => mediaById.get(id)).filter((m) => m !== undefined).map((m) => this.media.view(m)),
          }
        : null,
      variants: p.variants.map((v) => ({ sku: v.sku, size: v.size, heightRange: v.heightRange, color: v.color.name, price: toRubles(v.price), oldPrice: v.oldPrice == null ? null : toRubles(v.oldPrice), stock: v.available })),
    };
  }
}

/** Страница списка: после решений пачкой последней страницы может уже не быть — показываем новую последнюю */
function place(total: number, asked: number) {
  const pages = Math.max(1, Math.ceil(total / MODERATION_PAGE));
  const page = Math.min(asked, pages);
  return { slice: { skip: (page - 1) * MODERATION_PAGE, take: MODERATION_PAGE }, view: { total, page, pages } };
}

/** Чем правка отличается от витрины — только изменённые поля */
function changesOf(p: Row, data: RevisionData, media: Row['media'], names: Names): Change[] {
  const out: Change[] = [];
  const add = (field: string, before: string | null | undefined, after: string | null | undefined) => {
    if ((before ?? '') !== (after ?? '')) out.push({ field, before: before || '—', after: after || '—' });
  };
  const gone = 'больше нет в справочнике';
  add('Название', p.title, data.title);
  if (p.brandId !== data.brandId) add('Бренд', p.brand.name, names.brands.get(data.brandId) ?? gone);
  if (p.categoryId !== data.categoryId) add('Категория', p.category.name, names.categories.get(data.categoryId) ?? gone);
  add('Пол', GENDER[p.gender], GENDER[data.gender]);
  for (const [field, label] of TEXTS) add(label, p[field], data[field]);
  if (typeof data.premium === 'boolean') add('Премиум-коллекция', p.premium ? 'да' : 'нет', data.premium ? 'да' : 'нет');
  const specialties = (ids: string[]) => ids.flatMap((id) => names.specialties.get(id) ?? []).sort().join(', ');
  add('Специальности', specialties(p.specialties.map((s) => s.specialtyId)), specialties(data.specialtyIds));
  if ((p.description ?? '') !== (data.description ?? '')) out.push({ field: 'Описание', before: '', after: 'изменено' });
  const live = p.media.filter((m) => m.approved);
  const added = media.filter((m) => !m.approved).length;
  const removed = live.filter((m) => !media.includes(m)).length;
  const moved = [...live].sort((a, b) => Number(b.isMain) - Number(a.isMain) || a.position - b.position).map((m) => m.id).join() !== media.map((m) => m.id).join();
  if (added || removed) out.push({ field: 'Фото и видео', before: '', after: [added && `+${added}`, removed && `−${removed}`].filter(Boolean).join(', ') });
  else if (moved) out.push({ field: 'Фото и видео', before: '', after: 'другой порядок' });
  return out;
}
