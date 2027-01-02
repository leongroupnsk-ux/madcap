import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { MAX_PHOTO_MB, MIN_PHOTOS, clothesChart, sizeExample, sizeKind, normalizeVariant, sizeSpan, rebaseText, toKopecks, toRubles, type ProductCreateInput, type ProductSaveInput, type ProductText, type VariantInput } from '@aesculap/shared';
import { ModerationStatus, Prisma, type Product, type ProductMedia, type ProductRevision, type ProductVariant, type Supplier, type User } from '@prisma/client';
import { AuditService } from '../common/audit.service';
import { retryDeadlock } from '../common/deadlock';
import { repriceSales } from '../promotions/price';
import { open, readFile } from 'node:fs/promises';
import { formatOf } from '../common/images';
import { PrismaService } from '../common/prisma.service';
import { StockService } from '../common/stock.service';
import { shortId, slugify } from '../common/slug';
import { known } from '../common/known';
import { int } from '../storefront/catalog-query';
import { MediaService } from './media.service';
import { LIVE, PENDING_REVISION, gapsOf, isLive, photosIn, takenDown, type Gap } from './moderation-rules';
import { RestockService } from '../favorites/restock.service';

/** Поля, правка которых у опубликованного товара идёт через модерацию (ТЗ §7.3). */
const TEXT_FIELDS = ['title', 'brandId', 'categoryId', 'gender', 'fabric', 'treatment', 'washing', 'description', 'premium'] as const;
type TextFields = Pick<Product, (typeof TEXT_FIELDS)[number]>;

export type RevisionData = TextFields & {
  specialtyIds: string[];
  media: { order: string[]; mainId: string | null; removed: string[] };
};

type MediaState = RevisionData['media'];
type Pack = Pick<ProductVariant, 'weightG' | 'lengthMm' | 'widthMm' | 'heightMm'>;
/** Вариант к записи. Без упаковки бывает только тот, которого форма не видела */
type VariantDraft = Omit<VariantInput, keyof Pack> & Pack;

type FullProduct = Product & {
  variants: ProductVariant[];
  media: ProductMedia[];
  specialties: { specialtyId: string }[];
  revisions: ProductRevision[];
  brand?: { name: string };
};

const include = {
  variants: { orderBy: [{ size: 'asc' }, { sku: 'asc' }] },
  media: { orderBy: { position: 'asc' } },
  specialties: { select: { specialtyId: true } },
  revisions: { where: { status: { in: ['pending', 'rejected'] } }, orderBy: { createdAt: 'desc' }, take: 1 },
  brand: { select: { name: true } },
} satisfies Prisma.ProductInclude;

type ListQuery = { q?: string; status?: string; sort?: string; page?: string };

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    private readonly restock: RestockService,
    private readonly stock: StockService,
  ) {}

  // ─── чтение ──────────────────────────────────────────────────────────

  async list(supplierId: string, query: ListQuery) {
    const take = 50;
    const page = int(query.page, 1, 1_000_000);
    const where: Prisma.ProductWhereInput = { supplierId };
    if (query.status === 'revision') {
      where.moderationStatus = { in: LIVE };
      where.revisions = { some: { status: 'pending' } };
    } else if (query.status === 'out_of_stock') where.variants = { none: { available: { gt: 0 } } };
    else where.moderationStatus = known(ModerationStatus, query.status);
    if (query.q?.trim()) {
      const q = query.q.trim();
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { variants: { some: { sku: { contains: q, mode: 'insensitive' } } } },
        { externalId: { contains: q, mode: 'insensitive' } },
      ];
    }
    const orderBy: Prisma.ProductOrderByWithRelationInput =
      query.sort === 'title' ? { title: 'asc' } : query.sort === 'created' ? { createdAt: 'desc' } : { updatedAt: 'desc' };

    const [total, rows] = await Promise.all([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({
        where,
        orderBy,
        skip: (page - 1) * take,
        take,
        include: {
          brand: { select: { name: true } },
          variants: { select: { sku: true, size: true, price: true, available: true } },
          media: { where: { type: 'photo' }, orderBy: [{ isMain: 'desc' }, { position: 'asc' }], take: 1 },
          revisions: { where: PENDING_REVISION, select: { id: true }, take: 1 },
        },
      }),
    ]);

    return {
      total,
      page,
      pages: Math.max(1, Math.ceil(total / take)),
      items: rows.map((p) => {
        const prices = p.variants.map((v) => v.price);
        return {
          id: p.id,
          title: p.title,
          brand: p.brand.name,
          sku: p.variants[0]?.sku ?? p.externalId ?? '—',
          thumbUrl: p.media[0] ? this.media.view(p.media[0]).thumbUrl : null,
          priceFrom: prices.length ? Math.min(...prices) : null,
          sizes: sizeSpan(p.variants.map((v) => v.size)),
          stock: p.variants.reduce((s, v) => s + v.available, 0),
          moderationStatus: p.moderationStatus,
          takenDown: takenDown(p),
          rejectReason: p.moderationStatus === 'rejected' ? p.rejectReason : null,
          hasPendingRevision: p.revisions.length > 0,
          source: p.source,
          updatedAt: p.updatedAt,
        };
      }),
    };
  }

  /** Плитки дашборда (ТЗ §7.2): заказы и продажи появятся на этапе 4. */
  async summary(supplierId: string) {
    const [total, published, pending, revisions, zeroStock, lastImport] = await Promise.all([
      this.prisma.product.count({ where: { supplierId } }),
      this.prisma.product.count({ where: { supplierId, moderationStatus: 'published' } }),
      this.prisma.product.count({ where: { supplierId, moderationStatus: 'pending' } }),
      this.prisma.productRevision.count({ where: { AND: [PENDING_REVISION, { product: { supplierId } }] } }),
      this.prisma.product.count({ where: { supplierId, moderationStatus: 'published', variants: { none: { available: { gt: 0 } } } } }),
      this.prisma.importJob.findFirst({ where: { supplierId }, orderBy: { createdAt: 'desc' }, omit: { payload: true } }),
    ]);
    return {
      total,
      published,
      onModeration: pending + revisions,
      zeroStock,
      lastImport: lastImport && {
        id: lastImport.id, fileName: lastImport.fileName, status: lastImport.status, totalRows: lastImport.totalRows,
        newProducts: lastImport.newProducts, updates: lastImport.updates, errorRows: lastImport.errorRows, createdAt: lastImport.createdAt,
      },
    };
  }

  async get(supplierId: string, id: string) {
    return this.view(await this.load(supplierId, id));
  }

  private async load(supplierId: string, id: string): Promise<FullProduct> {
    const p = await this.prisma.product.findFirst({ where: { id, supplierId }, include });
    if (!p) throw new NotFoundException({ message: 'Товар не найден' });
    return p;
  }

  /** Для поставщика: если есть ревизия на модерации — показываем его правки поверх живой версии. У товара не с витрины правится сама карточка. */
  view(p: FullProduct) {
    const revision = isLive(p) ? p.revisions[0] : undefined;
    const { media, mainId } = mediaNow(p);
    return {
      id: p.id,
      slug: p.slug,
      ...textNow(p),
      moderationStatus: p.moderationStatus,
      takenDown: takenDown(p),
      rejectReason: p.rejectReason,
      source: p.source,
      manualOverride: p.manualOverride,
      externalId: p.externalId,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      revision: revision ? { id: revision.id, status: revision.status, rejectReason: revision.rejectReason, createdAt: revision.createdAt } : null,
      variants: p.variants.map((v) => ({
        id: v.id,
        sku: v.sku,
        size: v.size,
        heightRange: v.heightRange,
        colorId: v.colorId,
        price: toRubles(v.price),
        oldPrice: v.oldPrice == null ? null : toRubles(v.oldPrice),
        stock: v.stock,
        reserved: v.reserved,
        available: v.available,
        refusedStock: v.refusedStock,
        supplierSize: v.supplierSize,
        weightG: v.weightG,
        lengthMm: v.lengthMm,
        widthMm: v.widthMm,
        heightMm: v.heightMm,
      })),
      media: media.map((m) => ({ ...this.media.view(m), isMain: m.id === mainId })),
    };
  }

  // ─── запись ──────────────────────────────────────────────────────────

  /** Бренд, категория, специальности и цвета должны существовать — иначе понятная ошибка, а не 500. */
  private async checkRefs(input: ProductText & { variants: { colorId: string }[] }) {
    const colorIds = [...new Set(input.variants.map((v) => v.colorId))];
    const [brand, category, specialties, colors] = await Promise.all([
      this.prisma.brand.count({ where: { id: input.brandId } }),
      this.prisma.category.count({ where: { id: input.categoryId } }),
      this.prisma.specialty.count({ where: { id: { in: input.specialtyIds } } }),
      this.prisma.color.count({ where: { id: { in: colorIds } } }),
    ]);
    const errors: Record<string, string> = {};
    if (!brand) errors.brandId = 'Бренд не найден';
    if (!category) errors.categoryId = 'Категория не найдена';
    if (specialties !== new Set(input.specialtyIds).size) errors.specialtyIds = 'Есть неизвестные специальности';
    if (colors !== colorIds.length) errors.variants = 'Есть неизвестные цвета';
    if (Object.keys(errors).length) throw new BadRequestException({ message: 'Проверьте поля формы', errors });
  }

  async create(supplier: Supplier, input: ProductCreateInput, actor: User) {
    // Ответ на первый запрос потерялся, и форма повторила его: товар уже есть
    const id = input.requestId;
    if (id && (await this.prisma.product.count({ where: { id, supplierId: supplier.id } }))) return this.save(supplier, id, input, actor);
    await this.checkRefs(input);
    const product = await this.prisma.product.create({
      data: {
        id,
        supplierId: supplier.id,
        slug: `${slugify(input.title) || 'tovar'}-${shortId()}`,
        ...textData(input),
        moderationStatus: 'draft',
        source: 'manual',
        specialties: { create: input.specialtyIds.map((specialtyId) => ({ specialtyId })) },
      },
    }).catch((e) => {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw new ConflictException({ message: 'Товар уже сохраняется — подождите немного и обновите страницу' });
      throw e;
    });
    await this.syncVariants(product.id, input).catch(async (e) => {
      // Варианты не прошли проверку — товара без них быть не должно: следующая попытка создала бы второй
      await this.prisma.product.delete({ where: { id: product.id } });
      throw e;
    });
    await this.audit.log(actor.id, 'product.create', 'product', product.id);
    return this.get(supplier.id, product.id);
  }

  /**
   * Сохранение. Черновик / отклонённый / на первичной модерации — правки применяются сразу.
   * Опубликованный / снятый — цены, остатки и варианты сразу, текст и медиа — в ревизию на модерацию.
   */
  async save(supplier: Supplier, id: string, input: ProductSaveInput, actor: User) {
    const was = await this.load(supplier.id, id);
    const draft = { ...input, ...mergeText(was, input) };
    await this.checkRefs(draft);
    await this.syncVariants(id, draft);

    const files = await retryDeadlock(() => this.prisma.$transaction(async (tx) => {
      // Замок — общий с решениями модератора: пока форма сохранялась, товар могли опубликовать или снять с витрины, и правка ушла бы
      // на витрину без проверки или пропала. Что с ней делать, решаем по нынешнему статусу
      await tx.$queryRaw`SELECT id FROM products WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
      const p = await tx.product.findUniqueOrThrow({ where: { id }, include });
      const { order, mainId, removed: gone } = mergeMedia(p, input, was.media.map((m) => m.id));
      const removed = p.media.filter((m) => gone.includes(m.id));
      const text = mergeText(p, input);
      const forget = (status: ProductRevision['status'][]) => tx.productRevision.deleteMany({ where: { productId: id, status: { in: status } } });

      if (!isLive(p)) {
        await forget(['pending', 'rejected']);
        await tx.product.update({ where: { id }, data: { ...textData(text), manualOverride: p.source !== 'manual' ? true : p.manualOverride } });
        await tx.productSpecialty.deleteMany({ where: { productId: id } });
        await tx.productSpecialty.createMany({ data: text.specialtyIds.map((specialtyId) => ({ productId: id, specialtyId })) });
        // Фото не меняли — не меняем и места: фото из фида, которые ещё скачиваются, встанут между нынешними
        const now = mediaNow(p);
        const same = input.media.was && mainId === now.mainId && order.join() === now.media.map((m) => m.id).join();
        if (!same) for (const [i, mid] of order.entries()) await tx.productMedia.updateMany({ where: { id: mid }, data: { position: i, isMain: mid === mainId } });
        await tx.productMedia.deleteMany({ where: { id: { in: removed.map((m) => m.id) } } });
        return removed;
      }
      const live: RevisionData = {
        ...pickText(p),
        specialtyIds: p.specialties.map((s) => s.specialtyId).sort(),
        media: { order: p.media.filter((m) => m.approved).map((m) => m.id), mainId: p.media.find((m) => m.isMain && m.approved)?.id ?? null, removed: [] },
      };
      const next: RevisionData = {
        ...pickText(textData(text)),
        specialtyIds: [...text.specialtyIds].sort(),
        media: { order, mainId, removed: gone },
      };
      const changed = differs(live, next);
      // Правку, которая уже ждала модератора, мог прислать фид. Меняли только цену — его тексты и дальше обновляет он
      const own = changed && differs(pendingData(p) ?? live, next);
      // Отказ по правке из фида помним: по нему импорт не отправляет модератору тот же текст снова
      await forget(!changed && onlyFed(p, input) ? ['pending'] : ['pending', 'rejected']);
      // Остатки и цены меняются без модерации, но в списке «недавно изменённые» товар должен подняться
      await tx.product.update({ where: { id }, data: { updatedAt: new Date(), ...(own && p.source !== 'manual' ? { manualOverride: true } : {}) } });
      if (changed) {
        await tx.productRevision.create({ data: { productId: id, data: next as unknown as Prisma.InputJsonValue } });
        return [];
      }
      // Правки отменены: осталось ровно одобренное, а убранное — то, чего на витрине не было. Загруженное в соседней вкладке сюда не входит
      await tx.productMedia.deleteMany({ where: { id: { in: gone } } });
      return removed;
    }));
    await this.media.deleteFilesOf(files);
    await this.audit.log(actor.id, 'product.save', 'product', id);
    return this.get(supplier.id, id);
  }

  /** Размеры и ростовки — по справочнику. Написанное непонятно остаётся, только если уже было таким */
  private async sizes(db: Prisma.TransactionClient, input: ProductText & { variants: VariantDraft[] }, existing: ProductVariant[]) {
    const category = await db.category.findUniqueOrThrow({ where: { id: input.categoryId }, select: { slot: true } });
    const brand = await db.brand.findUniqueOrThrow({ where: { id: input.brandId }, select: { sizeChart: true } });
    const opts = { ...sizeKind(category.slot, input.title, existing.map((v) => v.size)), chart: clothesChart(brand.sizeChart) };
    const changed = new Set<number>();
    const list = input.variants.map((v, i) => {
      const e = existing.find((x) => x.id === v.id);
      if (e && e.size === v.size && (e.heightRange ?? '') === (v.heightRange || '')) {
        // Перекрасили — и вещь могла совпасть с соседней
        if (e.colorId !== v.colorId) changed.add(i);
        return { size: e.size, heightRange: e.heightRange, supplierSize: e.supplierSize };
      }
      changed.add(i);
      const n = normalizeVariant(v.size, v.heightRange, opts);
      if (!('error' in n)) return n;
      const message =
        n.error === 'height'
          ? `${v.sku}: рост «${v.heightRange}» не понят. Напишите, например, «170–176» или «рост 170»`
          : `${v.sku}: размера «${v.size}» нет в справочнике. ${sizeExample(opts)}`;
      throw new BadRequestException({ message, errors: { variants: message } });
    });
    // «L» и «48» — на витрине одно и то же: покупатель увидел бы одну вещь вместо двух. Старые повторы сохранять не мешаем
    const label = (i: number) => [input.variants[i].colorId, list[i].size, list[i].heightRange].join('|');
    for (const i of changed) {
      const j = list.findIndex((_, k) => k !== i && label(k) === label(i));
      if (j < 0) continue;
      const message = `${input.variants[i].sku} и ${input.variants[j].sku}: одинаковые цвет, размер и рост — на сайте это ${[list[i].size, list[i].heightRange].filter(Boolean).join(' · ')}`;
      throw new BadRequestException({ message, errors: { variants: message } });
    }
    return list;
  }

  private async syncVariants(productId: string, input: ProductSaveInput) {
    const twice = (list: { sku: string }[]) => list.map((v) => v.sku.toLowerCase()).find((s, i, skus) => skus.indexOf(s) !== i);
    const dup = twice(input.variants);
    if (dup) throw new BadRequestException({ message: `SKU ${dup} повторяется`, errors: { variants: `SKU ${dup} повторяется` } });
    const taken = (sku?: string) => {
      if (!sku) return;
      const message = `SKU ${sku} в этой карточке уже есть: вариант появился, пока она была открыта. Обновите страницу и проверьте его. Если это другая вещь, добавьте её с другим SKU`;
      throw new BadRequestException({ message, errors: { variants: message } });
    };
    const moving = await this.prisma.productVariant.findMany({ where: { productId, movedToId: { not: null } } });
    // Вещь переезжает в другую карточку, а та ещё не на витрине (import/relink.ts): строк две, а вещь одна — остаток, цена и SKU общие
    const twins = await this.prisma.productVariant.findMany({ where: { OR: [{ movedToId: productId, productId: { not: productId } }, ...moving.map((e) => ({ productId: e.movedToId!, sku: e.sku }))] }, select: { id: true, sku: true } });
    try {
      await retryDeadlock(() => this.prisma.$transaction(async (tx) => {
        // Карточка из двух вкладок сохраняется по очереди: варианты читаем под замком, и изменённое секундой раньше не откатывается
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId}::uuid FOR NO KEY UPDATE`;
        // Все строки сразу и в том же порядке, что у резерва заказа: иначе карточка и заказ на две вещи ждали бы друг друга
        await tx.$queryRaw`SELECT id FROM product_variants WHERE "productId" = ${productId}::uuid OR id = ANY(${twins.map((t) => t.id)}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
        const existing = await tx.productVariant.findMany({ where: { productId } });
        const variants = mergeVariantList(existing, input);
        // Пока форма была открыта, вещь переехала в другую карточку или её убрали: записали бы её второй копией
        const lost = variants.find((v) => v.id && !existing.some((e) => e.id === v.id));
        if (lost) throw new ConflictException({ message: `Варианта ${lost.sku} в этой карточке больше нет — обновите страницу`, errors: { variants: 'Список вариантов изменился' } });
        taken(twice(variants));
        const sizes = await this.sizes(tx, { ...input, variants }, existing);
        // Новый вариант узнали по SKU, но это другая вещь: она встала бы на место добавленной из другой вкладки, а ту могли уже заказать
        taken(variants.find((v, i) => {
          const e = existing.find((x) => x.id === v.id);
          const found = e && input.variants.some((x) => !x.id && x.key !== e.id && x.sku.toLowerCase() === v.sku.toLowerCase());
          return found && (v.colorId !== e.colorId || sizes[i].size !== e.size || (sizes[i].heightRange || null) !== e.heightRange);
        })?.sku);
        const gone = existing.filter((e) => !variants.some((v) => v.id === e.id));
        // Вещь продана и ждёт отгрузки: без варианта отправление осталось бы без товара
        const removed = await tx.productVariant.deleteMany({ where: { id: { in: gone.map((v) => v.id) }, reserved: 0 } });
        if (removed.count !== gone.length) {
          const busy = await tx.productVariant.findFirst({ where: { id: { in: gone.map((v) => v.id) }, reserved: { gt: 0 } } });
          const message = `Вариант ${busy?.sku ?? ''} есть в открытых заказах — удалить его нельзя. Чтобы снять с продажи, поставьте остаток 0`;
          throw new ConflictException({ message, errors: { variants: message } });
        }
        const stocks: { id: string; stock: number }[] = [];
        for (const [i, v] of variants.entries()) {
          const data = {
            sku: v.sku,
            ...sizes[i],
            colorId: v.colorId,
            price: toKopecks(v.price),
            oldPrice: v.oldPrice ? toKopecks(v.oldPrice) : null,
            weightG: v.weightG,
            lengthMm: v.lengthMm,
            widthMm: v.widthMm,
            heightMm: v.heightMm,
          };
          const e = existing.find((x) => x.id === v.id);
          if (!e) await tx.productVariant.create({ data: { ...data, id: v.key, productId, stock: v.stock, saidStock: v.stock, stockAt: new Date() } });
          else {
            await tx.productVariant.update({ where: { id: e.id }, data });
            // Остаток не меняли — не трогаем: пока форма была открыта, его могли изменить продажа или фид
            const twin = twins.find((x) => x.sku === e.sku);
            const repriced = data.price !== e.price || data.oldPrice !== e.oldPrice;
            if (twin && (repriced || v.sku !== e.sku)) await tx.productVariant.update({ where: { id: twin.id }, data: { sku: v.sku, ...(repriced ? { price: data.price, oldPrice: data.oldPrice } : {}) } });
            if (v.stock !== (v.stockWas ?? e.stock)) for (const x of twin ? [e, twin] : [e]) stocks.push({ id: x.id, stock: v.stock });
          }
        }
        await this.stock.report(stocks, { trusted: true, tx });
      }));
      // Цена поставщика могла измениться — акционная цена пересчитывается от неё.
      await repriceSales(this.prisma);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException({ message: 'SKU уже используется в этом товаре', errors: { variants: 'SKU повторяется' } });
      }
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2003') {
        throw new BadRequestException({ message: 'Выбран несуществующий цвет', errors: { variants: 'Проверьте цвет' } });
      }
      throw e;
    }
    // Остаток мог вырасти с нуля — подписчикам «Сообщить о поступлении» уйдёт письмо (если подписки есть)
    await this.restock.check({ variantIds: (await this.prisma.productVariant.findMany({ where: { productId }, select: { id: true } })).map((v) => v.id) }).catch(() => undefined);
  }

  async submit(supplier: Supplier, id: string, actor: User) {
    const p = await this.load(supplier.id, id);
    // Повторное нажатие: товар уже в очереди
    if (p.moderationStatus === 'pending') return this.get(supplier.id, id);
    const refused = notReady(p);
    if (refused) throw new BadRequestException({ message: refused });
    if (!(await this.toModeration([id], actor)).length) throw new ConflictException({ message: STALE });
    return this.get(supplier.id, id);
  }

  /** После массового отказа: отправить снова, не открывая каждую карточку. Текст не трогаем, и фид продолжает его обновлять */
  async bulkSubmit(supplier: Supplier, ids: string[], actor: User) {
    const rows = await this.prisma.product.findMany({
      where: { id: { in: ids }, supplierId: supplier.id },
      select: { id: true, title: true, moderationStatus: true, description: true, media: { select: { type: true } }, variants: { select: { id: true } } },
      orderBy: { title: 'asc' },
    });
    const refused = new Map(rows.map((p) => [p.id, p.moderationStatus === 'pending' ? 'Уже на модерации' : notReady(p)]));
    const sent = new Set(await this.toModeration(rows.filter((p) => !refused.get(p.id)).map((p) => p.id), actor));
    return { submitted: sent.size, skipped: rows.filter((p) => !sent.has(p.id)).map((p) => ({ id: p.id, title: p.title, reason: refused.get(p.id) ?? STALE })) };
  }

  /** Строка журнала у каждого товара: от неё дашборд считает срок модерации. Ответ — что и правда отправлено */
  private async toModeration(ids: string[], actor: User) {
    return this.prisma.$transaction(async (tx) => {
      const sent = await tx.product.updateManyAndReturn({ where: { id: { in: ids }, moderationStatus: { in: SUBMITTABLE } }, data: { moderationStatus: 'pending', submittedAt: new Date(), rejectReason: null }, select: { id: true } });
      await tx.auditLog.createMany({ data: sent.map((p) => ({ actorId: actor.id, action: 'product.submit', entity: 'product', entityId: p.id })) });
      return sent.map((p) => p.id);
    });
  }

  async setHidden(supplier: Supplier, id: string, hidden: boolean, actor: User) {
    // Статус — в условии записи: иначе «Вернуть на витрину» отменяло бы снятие, которое модератор сделал секундой раньше
    const res = await this.prisma.product.updateMany({ where: { id, supplierId: supplier.id, moderationStatus: hidden ? 'published' : 'hidden' }, data: { moderationStatus: hidden ? 'hidden' : 'published', autoHidden: false } });
    if (!res.count) {
      const p = await this.load(supplier.id, id);
      if (takenDown(p)) throw new BadRequestException({ message: 'Товар с витрины снял модератор. Обновите страницу: там причина и что делать дальше' });
      throw new BadRequestException({ message: hidden ? 'Снять с витрины можно только опубликованный товар' : 'Товар не снят с витрины' });
    }
    await this.audit.log(actor.id, hidden ? 'product.hide' : 'product.unhide', 'product', id);
    return this.get(supplier.id, id);
  }

  async bulkHide(supplier: Supplier, ids: string[], actor: User) {
    const res = await this.prisma.product.updateMany({ where: { id: { in: ids }, supplierId: supplier.id, moderationStatus: 'published' }, data: { moderationStatus: 'hidden', autoHidden: false } });
    await this.audit.log(actor.id, 'product.bulk_hide', 'supplier', supplier.id, { ids });
    return { hidden: res.count };
  }

  async remove(supplier: Supplier, id: string, actor: User) {
    const p = await this.load(supplier.id, id);
    if (p.publishedAt) throw new BadRequestException({ message: 'Товар уже был на витрине — его можно только снять с витрины' });
    // Вещь могла приехать сюда из другой карточки вместе с открытыми заказами: без неё отправление осталось бы без товара
    const gone = await this.prisma.product.deleteMany({ where: { id, variants: { none: { reserved: { gt: 0 } } } } });
    if (!gone.count) throw new ConflictException({ message: 'В товаре есть вещи из открытых заказов — удалить его нельзя, пока они не отправлены' });
    await this.media.deleteFilesOf(p.media);
    await this.audit.log(actor.id, 'product.delete', 'product', id);
  }

  /**
   * Цвет фото (ТЗ §4.3: фото меняются по цвету). Это разметка, а не новый контент, поэтому применяется
   * сразу, без модерации; выбрать можно только цвет одного из вариантов товара или «для всех цветов».
   */
  async setMediaColor(supplier: Supplier, id: string, mediaId: string, colorId: string | null, actor: User) {
    const p = await this.load(supplier.id, id);
    const m = p.media.find((x) => x.id === mediaId);
    if (!m || m.type !== 'photo') throw new NotFoundException({ message: 'Фото не найдено' });
    if (colorId && !p.variants.some((v) => v.colorId === colorId)) throw new BadRequestException({ message: 'У товара нет вариантов этого цвета' });
    await this.prisma.productMedia.update({ where: { id: mediaId }, data: { colorId } });
    await this.audit.log(actor.id, 'product.media_color', 'product', id, { mediaId, colorId });
    return this.get(supplier.id, id);
  }

  /** file.path — временный файл загрузки: по его началу видно, фото это или видео, и видео не читается в память целиком */
  /** mediaId — номер файла, который придумала форма: повтор после обрыва связи не добавит его второй раз */
  async addMedia(supplier: Supplier, id: string, file: { path: string; size: number }, mediaId?: string) {
    const { media } = await this.load(supplier.id, id);
    if (mediaId && media.some((m) => m.id === mediaId)) return this.get(supplier.id, id);
    const fd = await open(file.path);
    const head = await fd.read(Buffer.alloc(64), 0, 64, 0).finally(() => fd.close());
    const format = formatOf(head.buffer.subarray(0, head.bytesRead));
    if (format === 'mp4' || format === 'mov') await this.media.addVideo(id, file.path, mediaId);
    else if (format) {
      if (file.size > MAX_PHOTO_MB * 1048576) throw new BadRequestException({ message: `Фото больше ${MAX_PHOTO_MB} МБ` });
      await this.media.addPhoto(id, await readFile(file.path), { id: mediaId });
    }
    else throw new BadRequestException({ message: 'Поддерживаются фото JPG, PNG, WebP, HEIC и видео mp4, mov' });
    return this.get(supplier.id, id);
  }

  async exportCsv(supplierId: string): Promise<string> {
    const rows = await this.prisma.productVariant.findMany({
      where: { product: { supplierId } },
      include: { product: { include: { brand: true, category: true } }, color: true },
      orderBy: [{ product: { title: 'asc' } }, { sku: 'asc' }],
    });
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['external_id', 'title', 'brand', 'category', 'sku', 'size', 'height_range', 'color', 'price', 'old_price', 'stock', 'status'];
    const lines = rows.map((v) =>
      [v.product.externalId, v.product.title, v.product.brand.name, v.product.category.name, v.sku, v.size, v.heightRange, v.color.name, toRubles(v.price), v.oldPrice == null ? '' : toRubles(v.oldPrice), v.stock, v.product.moderationStatus]
        .map(esc)
        .join(';'),
    );
    return '﻿' + [head.join(';'), ...lines].join('\r\n');
  }
}

const SUBMITTABLE: ModerationStatus[] = ['draft', 'rejected'];
const STALE = 'Статус товара изменился — обновите страницу';
const GAP_ADVICE: Record<Gap, (photos: number) => string> = {
  photos: (n) => `нужно минимум ${MIN_PHOTOS} фото (сейчас ${n})`,
  variants: () => 'добавьте хотя бы один вариант с ценой и остатком',
  description: () => 'добавьте описание',
};

/** Почему карточку нельзя отправить на модерацию; null — можно */
function notReady(p: Pick<Product, 'moderationStatus' | 'description'> & { media: { type: string }[]; variants: unknown[] }) {
  if (!SUBMITTABLE.includes(p.moderationStatus)) return 'Отправить на модерацию можно черновик или отклонённый товар';
  const photos = photosIn(p.media);
  const gaps = gapsOf({ photos, variants: p.variants, description: p.description });
  return gaps.length ? `Нельзя отправить на модерацию: ${gaps.map((g) => GAP_ADVICE[g](photos)).join('; ')}` : null;
}

/** Правка опубликованного товара, которая ждёт модератора */
function pendingData(p: FullProduct): RevisionData | null {
  const rev = isLive(p) ? p.revisions[0] : undefined;
  return rev?.status === 'pending' ? (rev.data as unknown as RevisionData) : null;
}

/** Тексты и свойства, как их видит поставщик: с правкой, которая ждёт модератора */
function textNow(p: FullProduct): ProductText {
  const rev = pendingData(p);
  return { ...pickText(rev ?? p), specialtyIds: rev ? rev.specialtyIds : p.specialties.map((s) => s.specialtyId) };
}

const byId = (ids: string[]) => [...ids].sort().join();
/** Тексты, свойства, фото или видео поменяли в этой форме. Вкладка без was открыта до обновления сайта — считаем, что да */
const touched = ({ was, media, ...text }: ProductSaveInput) =>
  !was || !media.was || TEXT_FIELDS.some((f) => text[f] !== was[f]) || byId(text.specialtyIds) !== byId(was.specialtyIds) || media.order.join() !== media.was.order.join() || media.mainId !== media.was.mainId;

/** Тексты и фото карточки ведёт фид, и в этой форме поставщик их не менял — только цены и остатки */
const onlyFed = (p: FullProduct, input: ProductSaveInput) => p.source !== 'manual' && !p.manualOverride && !touched(input);

/** Правка, которую модератор отклонил: открытая форма ещё показывает её, а не витрину */
function refusedData(p: FullProduct, input: ProductSaveInput): RevisionData | null {
  const rev = isLive(p) ? p.revisions[0] : undefined;
  // Её прислал фид, а поставщик поменял только цену: второй раз модератору не отправляем
  return rev?.status === 'rejected' && !onlyFed(p, input) ? (rev.data as unknown as RevisionData) : null;
}

const differs = (a: RevisionData, b: RevisionData) =>
  TEXT_FIELDS.some((f) => (a[f] ?? '') !== (b[f] ?? '')) || byId(a.specialtyIds) !== byId(b.specialtyIds) || a.media.order.join() !== b.media.order.join() || a.media.mainId !== b.media.mainId;

/** Изменённое в форме — поверх нынешнего. Без was (вкладка открыта до обновления сайта) — всё из формы */
function mergeText(p: FullProduct, input: ProductSaveInput): ProductText {
  const { was } = input;
  if (!was) return input;
  const now = textNow(p);
  const refused = refusedData(p, input);
  if (refused) {
    // Поправили замечание модератора в той же вкладке: остальное из отклонённой правки уходит на проверку вместе с исправлением
    for (const f of TEXT_FIELDS) if ((refused[f] ?? '') === (was[f] ?? '')) Object.assign(now, { [f]: refused[f] });
    if (byId(refused.specialtyIds) === byId(was.specialtyIds)) now.specialtyIds = refused.specialtyIds;
  }
  return rebaseText(was, input, now);
}

const packOf = ({ weightG, lengthMm, widthMm, heightMm }: Pack): Pack => ({ weightG, lengthMm, widthMm, heightMm });
const samePack = (a: Pack, b: Pack) => a.weightG === b.weightG && a.lengthMm === b.lengthMm && a.widthMm === b.widthMm && a.heightMm === b.heightMm;

/** Варианты после сохранения: изменённое в форме — поверх нынешнего. Убираем только то, что форма видела и чего в ней не стало */
function mergeVariantList(existing: ProductVariant[], { variants, was }: Pick<ProductSaveInput, 'variants' | 'was'>): VariantDraft[] {
  if (!was) return variants;
  const seen = new Map(was.variants.map((v) => [v.id, v]));
  const rows = new Map(existing.map((e) => [e.id, e]));
  // Упаковка в форме одна на все варианты и взята из первого. Не меняли её — у каждого остаётся своя, у нового и незаполненного — как у первого
  const first = was.variants[0];
  const packFor = (v: Pack, e?: ProductVariant) => {
    const now = first && samePack(v, first) ? [e, rows.get(first.id)] : [];
    return packOf(now.find((x) => x?.weightG && x.lengthMm && x.widthMm && x.heightMm) ?? v);
  };
  const fresh = existing.filter((e) => !seen.has(e.id) && !variants.some((v) => v.id === e.id));
  // Узнанное по номеру по SKU уже не ищем: его могли переименовать, а прежний SKU отдать следующему варианту
  const keyed = new Set(variants.map((v) => v.key));

  const own = variants.flatMap((v): VariantDraft[] => {
    const e = v.id ? rows.get(v.id) : undefined;
    const w = v.id ? seen.get(v.id) : undefined;
    // Уже записан: ответ на прошлое сохранение потерялся — узнаём по номеру, или тот же SKU добавили и в другой вкладке. Это он же, а не второй
    if (!v.id) return [{ ...v, ...packFor(v), id: (fresh.find((x) => x.id === v.key) ?? fresh.find((x) => !keyed.has(x.id) && x.sku.toLowerCase() === v.sku.toLowerCase()))?.id }];
    if (!w) return [{ ...v, ...packFor(v, e) }];
    const size = v.size === w.size && (v.heightRange || null) === (w.heightRange || null);
    // Цена и старая цена — пара: из двух вкладок сложилась бы скидка, которую никто не назначал
    const price = v.price === w.price && (v.oldPrice || null) === (w.oldPrice || null);
    // Убрали в другой вкладке: не меняли здесь — не возвращаем, меняли — дальше будет отказ
    if (!e) return size && price && v.sku === w.sku && v.colorId === w.colorId && v.stock === (v.stockWas ?? v.stock) ? [] : [v];
    return [{
      ...v,
      ...packFor(v, e),
      sku: v.sku === w.sku ? e.sku : v.sku,
      colorId: v.colorId === w.colorId ? e.colorId : v.colorId,
      ...(size ? { size: e.size, heightRange: e.heightRange } : {}),
      ...(price ? { price: toRubles(e.price), oldPrice: e.oldPrice === null ? null : toRubles(e.oldPrice) } : {}),
    }];
  });
  const repacked = variants.find((v) => first && !samePack(v, first));
  const theirs = fresh.filter((e) => !own.some((v) => v.id === e.id)).map((e): VariantDraft => ({
    id: e.id, sku: e.sku, size: e.size, heightRange: e.heightRange, colorId: e.colorId, stock: e.stock, stockWas: e.stock,
    price: toRubles(e.price), oldPrice: e.oldPrice === null ? null : toRubles(e.oldPrice), ...packOf(repacked ?? e),
  }));
  return [...own, ...theirs];
}

/** Фото и видео, как их видит поставщик: с правкой, которая ждёт модератора. Ещё не сохранённые — в конце */
function mediaNow(p: FullProduct, rev = pendingData(p)) {
  if (!rev) return { media: p.media, mainId: p.media.find((m) => m.isMain)?.id ?? null };
  const order = new Map(rev.media.order.map((id, i) => [id, i]));
  const place = (m: ProductMedia) => order.get(m.id) ?? 999 + m.position;
  return { media: p.media.filter((m) => !rev.media.removed.includes(m.id)).sort((a, b) => place(a) - place(b)), mainId: rev.media.mainId };
}

/**
 * Список медиа после сохранения: изменённое в форме — поверх того, что на сервере сейчас. Карточка бывает открыта в двух вкладках, и фото
 * приходят из фида, пока её правят, поэтому убираем только то, что форма видела и чего в ней не стало.
 * before — медиа до начала сохранения: форма без was (вкладка открыта до обновления сайта) их не перечисляет, считаем, что видела все
 */
function mergeMedia(p: FullProduct, input: ProductSaveInput, before: string[]): MediaState {
  const { order: sent, mainId: sentMain, was } = input.media;
  // Правку отклонили, а форма показывает её список: он и есть основа, как и тексты (mergeText)
  const refused = refusedData(p, input);
  const left = (ids: string[]) => ids.filter((id) => p.media.some((m) => m.id === id)).join();
  const rev = refused && was && left(refused.media.order) === left(was.order) && refused.media.mainId === was.mainId ? refused : pendingData(p);
  const now = mediaNow(p, rev);
  const here = now.media.map((m) => m.id);
  const seen = new Set(was ? [...was.order, ...was.uploaded] : before);
  // Сохранено в соседней вкладке или скачано из фида. Загруженное там, но не сохранённое, не трогаем: судьбу файла решит его вкладка
  const saved = new Set([...(isLive(p) ? p.media.filter((m) => m.approved).map((m) => m.id) : here), ...(rev?.media.order ?? [])]);
  const theirs = here.filter((id) => saved.has(id) && !seen.has(id));
  // Убранное в соседней вкладке эта форма вернуть не просит: она о нём не знает
  const present = new Set(was ? here : p.media.map((m) => m.id));
  const own = sent.filter((id) => present.has(id));

  const sameOrder = was && sent.join() === was.order.join();
  const order = sameOrder ? here.filter((id) => own.includes(id) || theirs.includes(id)) : [...own, ...theirs];
  // Главное из отклонённой правки удалено вместе с отказом — остаётся то, что на витрине
  const main = [was && sentMain === was.mainId ? null : sentMain, ...(was ? [now.mainId, p.media.find((m) => m.isMain)?.id] : [])];
  return {
    order,
    mainId: main.find((id) => id && order.includes(id)) ?? order[0] ?? null,
    removed: p.media.map((m) => m.id).filter((id) => !order.includes(id) && (seen.has(id) || !here.includes(id))),
  };
}

export function pickText(src: TextFields) {
  return {
    title: src.title,
    brandId: src.brandId,
    categoryId: src.categoryId,
    gender: src.gender,
    fabric: src.fabric ?? '',
    treatment: src.treatment ?? '',
    washing: src.washing ?? '',
    description: src.description ?? '',
    premium: src.premium ?? false,
  };
}

function textData(input: Pick<ProductSaveInput, 'title' | 'brandId' | 'categoryId' | 'gender' | 'fabric' | 'treatment' | 'washing' | 'description' | 'premium'>): TextFields {
  return {
    title: input.title,
    brandId: input.brandId,
    categoryId: input.categoryId,
    gender: input.gender,
    fabric: input.fabric || null,
    treatment: input.treatment || null,
    washing: input.washing || null,
    description: input.description || null,
    premium: input.premium ?? false,
  };
}
