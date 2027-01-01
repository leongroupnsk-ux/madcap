import { Injectable, NotFoundException } from '@nestjs/common';
import { CAPSULE_SLOTS, DEFAULT_SIZE_CHART, fitsSize, heightGap, heightLabels, heightsOf, menuSection, sizeLabels, sizeRank, sizeSpan, sizesOf } from '@aesculap/shared';
import { Prisma, type SupplierStatus } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { SettingsService } from '../common/settings.service';
import { CATALOG_CACHE_FORMAT, CATALOG_VERSION_KEY } from './catalog-cache';
import { StorageService } from '../common/storage.service';
import { effective, shown } from '../promotions/price';
import { config } from '../config';
import { DeliveryService, parcelOf } from '../delivery/delivery.service';
import { cleanQuery, int, type CatalogQuery, type CleanQuery } from './catalog-query';
import { PHOTOS, PLAYABLE, photosFor, thumbKey } from './media-pick';
import { arrange, popularity, rankingDay, recommendedScore, type Place } from './ranking';
import { MAX_FIXED_WORDS, isKnown, planSearch, searchSql, type Lexicon, type SearchPlan } from './search-plan';
import { colorFixes, corrections, looksPersonal, misprints, normalizeQuery, swapLayout, typoBudget, vocabWords, words } from './search-text';

/** Контекст покупателя для «Подходит вам» (ТЗ §4.3): пол, размеры по слотам, ростовка, специальности. */
export type FitContext = {
  gender: string | null;
  heightCm: number | null;
  heightRange: string | null;
  specialtyIds: string[];
  /** unknown — размер нужен, но в анкете его нет: про обувь без размера нельзя сказать, что она подходит */
  sizeFor: (slot: string | null) => { size: string | null; unknown?: boolean };
};

function fitsProduct(
  p: { gender: string; category: { slot: string | null }; specialties: { specialtyId: string }[]; variants: { size: string; heightRange: string | null; available: number }[] },
  fit: FitContext,
) {
  if (fit.gender && p.gender !== 'unisex' && p.gender !== fit.gender) return false;
  const { size, unknown } = fit.sizeFor(p.category.slot);
  if (unknown) return false;
  const sizeOk = p.variants.some((v) => v.available > 0 && fitsSize(v.size, size) && heightGap(v.heightRange, fit.heightCm) === 0);
  const specOk = !p.specialties.length || p.specialties.some((s) => fit.specialtyIds.includes(s.specialtyId));
  return sizeOk && specOk;
}
/** Двойной размер («L–XL») считается и у L, и у XL: так его находят в фильтре */
function tally(rows: { value: string; count: number }[], split: (v: string) => string[]) {
  const out = new Map<string, number>();
  for (const r of rows) for (const v of split(r.value)) out.set(v, (out.get(v) ?? 0) + r.count);
  return [...out].map(([value, count]) => ({ value, count }));
}

export { swapLayout } from './search-text';

/**
 * У товара есть своя страница: опубликован, поставщик активен (и с выплатами — в проде). Раскупленный тоже: на его странице
 * ждут поступления. Карточка совсем без вариантов ничего не продаёт и не ждёт — страницы у неё нет.
 * status — другой статус поставщика: что появилось бы на витрине, если вернуть ему продажи.
 */
export function listedWhere(status: SupplierStatus = 'active') {
  return {
    moderationStatus: 'published',
    supplier: { status, ...(config.storefrontRequirePayouts ? { payoutStatus: 'active' as const } : {}) },
    variants: { some: {} },
  } satisfies Prisma.ProductWhereInput;
}

/** Что видит покупатель в каталоге, поиске и подборках (ТЗ §4.3, §7): то же и хотя бы один вариант в наличии */
export function visibleWhere(status: SupplierStatus = 'active'): Prisma.ProductWhereInput {
  return { ...listedWhere(status), variants: { some: { available: { gt: 0 } } } };
}

/** У каких товаров есть страница на сайте: в заказах, отзывах и капсулах остаются и снятые с витрины, ссылка на них вела бы на «Такой страницы нет» */
export async function openPages(prisma: PrismaService, slugs: (string | null | undefined)[]): Promise<Set<string>> {
  const asked = [...new Set(slugs.filter((s): s is string => Boolean(s)))];
  if (!asked.length) return new Set();
  const rows = await prisma.product.findMany({ where: { AND: [{ slug: { in: asked } }, listedWhere()] }, select: { slug: true } });
  return new Set(rows.map((r) => r.slug));
}

/** Опубликованный материал виден: статья или подборка редакции либо незаблокированного поставщика. Статьи приостановленного остаются */
export const visibleContent = {
  status: 'published',
  OR: [{ supplierId: null }, { supplier: { status: { not: 'blocked' } } }],
} satisfies Prisma.ArticleWhereInput & Prisma.CollectionWhereInput;
/** Подборка, в которой есть что купить: пустую в журнале и карте сайта не показываем */
export const filledCollection = () => ({ ...visibleContent, products: { some: { product: visibleWhere() } } }) satisfies Prisma.CollectionWhereInput;

@Injectable()
export class CatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly redis: RedisService,
    private readonly settings: SettingsService,
    private readonly delivery: DeliveryService,
  ) {}

  /** Короткий кэш в Redis для тяжёлых расчётов выдачи (ТЗ §11: p95 каталога ≤ 300 мс). */
  async cached<T>(key: string, ttlS: number, load: () => Promise<T>): Promise<T> {
    if (process.env.CATALOG_CACHE === 'off') return load();
    const ver = (await this.redis.soft((c) => c.get(CATALOG_VERSION_KEY))) ?? '0';
    return this.remember(`catalog:v${ver}.${CATALOG_CACHE_FORMAT}:${key}`, ttlS, load);
  }

  private remember<T>(k: string, ttlS: number, load: () => Promise<T>): Promise<T> {
    // Одновременные промахи по одному ключу ждут один расчёт, а не считают его каждый (лавина на холодном кэше).
    const running = this.inflight.get(k);
    if (running) return running as Promise<T>;
    const task = (async () => {
      const hit = await this.redis.cacheGet<T>(k);
      if (hit !== undefined) return hit;
      const value = await load();
      await this.redis.cacheSet(k, value, ttlS);
      return value;
    })().finally(() => this.inflight.delete(k));
    this.inflight.set(k, task);
    return task;
  }

  private readonly inflight = new Map<string, Promise<unknown>>();

  /**
   * Все разделы; filled — в самом разделе или в его подразделах есть что купить. Пустые на сайте не показываем.
   * Кэш — минута в версии каталога: публикация и снятие с витрины видны сразу, раскупленный раздел пропадает в течение минуты.
   */
  sections() {
    return this.cached('sections', 60, async () => {
      const [all, goods] = await Promise.all([
        this.prisma.category.findMany({ orderBy: [{ position: 'asc' }, { name: 'asc' }], select: { id: true, name: true, slug: true, parentId: true } }),
        this.prisma.product.groupBy({ by: ['categoryId'], where: visibleWhere() }),
      ]);
      const own = new Set(goods.map((g) => g.categoryId));
      return all.map((c) => ({ ...c, filled: own.has(c.id) || all.some((x) => x.parentId === c.id && own.has(x.id)) }));
    });
  }

  private async filledSections() {
    return (await this.sections()).filter((c) => c.filled);
  }

  /** Дерево разделов для мегаменю и чипов каталога */
  async categories() {
    const all = await this.filledSections();
    return all
      .filter((c) => !c.parentId)
      .map((c) => ({ id: c.id, name: c.name, slug: c.slug, children: all.filter((x) => x.parentId === c.id).map((x) => ({ id: x.id, name: x.name, slug: x.slug })) }));
  }

  private async categoryScope(slug?: string) {
    if (!slug) return { ids: null, category: null };
    const category = await this.prisma.category.findUnique({ where: { slug }, include: { parent: true, children: true } });
    if (!category) throw new NotFoundException({ message: 'Категория не найдена' });
    return { ids: [category.id, ...category.children.map((c) => c.id)], category };
  }

  /**
   * Слова витрины для разбора запроса: словарь опечаток (названия опубликованных товаров, их брендов, категорий
   * и специальностей; слова с ошибкой в него не попадают), цвета и специальности справочника. Кэш — 10 минут в версии
   * каталога: публикация и снятие товара, правка справочника его сбрасывают.
   */
  private lexicon(): Promise<Lexicon> {
    return this.cached('lexicon', 600, async () => {
      const named = { select: { id: true, name: true } };
      const [rows, colors, specialties] = await Promise.all([
        this.prisma.$queryRaw<{ w: string }[]>`
          SELECT DISTINCT w FROM (
            SELECT unnest(regexp_split_to_array(lower(title), '[^a-zа-яё0-9]+')) AS w FROM products WHERE "moderationStatus" = 'published'
            UNION ALL SELECT unnest(regexp_split_to_array(lower(name), '[^a-zа-яё0-9]+')) FROM brands b
              WHERE EXISTS (SELECT 1 FROM products p WHERE p."brandId" = b.id AND p."moderationStatus" = 'published')
            UNION ALL SELECT unnest(regexp_split_to_array(lower(name), '[^a-zа-яё0-9]+')) FROM categories
            UNION ALL SELECT unnest(regexp_split_to_array(lower(name), '[^a-zа-яё0-9]+')) FROM specialties
          ) t WHERE length(w) >= 3
          LIMIT 10000`,
        this.prisma.color.findMany(named),
        this.prisma.specialty.findMany(named),
      ]);
      const isMisprint = misprints(specialties);
      return { words: [...new Set(rows.flatMap((r) => vocabWords(r.w)))].filter((w) => !isMisprint(w)), colors, specialties };
    });
  }

  /** Что нашлось по строке, от точных совпадений к остальным (search-plan.ts), и цвета, которые в ней названы */
  private async search(q: string): Promise<Found> {
    const norm = normalizeQuery(q);
    return this.cached(`search:${norm}`, 60, async () => {
      const lex = await this.lexicon();
      const plan = planSearch(norm, lex);
      const found = await this.run(plan);
      if (await this.onShow(found)) return found;
      const wide = planSearch(norm, lex, true);
      return JSON.stringify(wide) === JSON.stringify(plan) ? found : this.run(wide);
    });
  }

  private async run(plan: SearchPlan): Promise<Found> {
    if (!plan.variants.length) return { hits: [], exact: [], near: [], sizes: [] };
    // Порог похожести слов (<%) — только для этой транзакции
    const hits = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL pg_trgm.word_similarity_threshold = 0.35');
      return tx.$queryRaw<Found['hits']>(searchSql(plan));
    });
    return { hits, exact: plan.exact, near: plan.near, sizes: plan.sizes };
  }

  /** Есть ли хоть один из найденных товаров сейчас на витрине (без фильтров и категории) */
  private async onShow({ hits }: Found) {
    return hits.length > 0 && (await this.prisma.product.findFirst({ where: { AND: [visibleWhere(), { id: { in: hits.map((h) => h.id) } }] }, select: { id: true } })) !== null;
  }

  /**
   * «Возможно, вы искали…» для пустой выдачи: слова с опечатками заменяются на ближайшие слова словаря
   * с запасом в одну опечатку сверх обычного (кроме коротких: «без» — не «жен»); предлагаем, только если по исправленному
   * запросу есть то, что в нём названо, а не просто похожее.
   */
  async didYouMean(q: string): Promise<string | null> {
    const norm = normalizeQuery(q);
    const lex = await this.lexicon();
    for (const str of [norm, normalizeQuery(swapLayout(norm))]) {
      const ws = words(str);
      let changed = false;
      const fixed = ws.map((w, i) => {
        if (i >= MAX_FIXED_WORDS || isKnown(w, ws, lex)) return w;
        const best = colorFixes(w, lex.colors)[0] ?? corrections(w, lex.words, Math.min(3, typoBudget(w.length) + Number(w.length > 3)), 1)[0];
        if (best && best !== w) changed = true;
        return best ?? w;
      });
      if (!changed) continue;
      const candidate = fixed.join(' ');
      if (candidate === norm) continue;
      if (await this.onShow(await this.run(planSearch(candidate, lex)))) return candidate;
    }
    return null;
  }

  /** Журнал запросов без результатов: нормализованный текст, счётчик, последняя дата. Без пользователя и IP. */
  async logEmpty(q: string) {
    const norm = normalizeQuery(q);
    if (norm.length < 2 || looksPersonal(norm)) return;
    await this.prisma.$executeRaw`
      INSERT INTO search_empty_queries (query, count, "firstAt", "lastAt") VALUES (${norm}, 1, now(), now())
      ON CONFLICT (query) DO UPDATE SET count = search_empty_queries.count + 1, "lastAt" = now()`;
  }

  /** Пустые запросы для админки: самые частые за период */
  async emptyQueries(days: number, limit: number, contains?: string) {
    const since = new Date(Date.now() - days * 86400_000);
    const where: Prisma.SearchEmptyQueryWhereInput = { lastAt: { gte: since }, ...(contains ? { query: { contains: normalizeQuery(contains) } } : {}) };
    const [items, total] = await Promise.all([
      this.prisma.searchEmptyQuery.findMany({ where, orderBy: [{ count: 'desc' }, { lastAt: 'desc' }], take: limit }),
      this.prisma.searchEmptyQuery.count({ where }),
    ]);
    return { since, total, items: items.map((i) => ({ query: i.query, count: i.count, firstAt: i.firstAt, lastAt: i.lastAt })) };
  }

  private async baseWhere(query: CleanQuery) {
    const scope = await this.categoryScope(query.category);
    const and: Prisma.ProductWhereInput[] = [visibleWhere()];
    if (scope.ids) and.push({ categoryId: { in: scope.ids } });
    const found = query.q ? await this.search(query.q) : null;
    if (found) and.push({ id: { in: found.hits.map((h) => h.id) } });
    return { where: { AND: and } as Prisma.ProductWhereInput, scope, found };
  }

  /** Какие товары и в каком порядке показать по запросу — общее для выдачи и подсказок */
  private async select(query: CleanQuery, fit: FitContext | null) {
    const { where: base, scope, found } = await this.baseWhere(query);
    const { color: colors, sale } = query;
    // Вещь двойного размера подходит под фильтр любого из двух
    const sizes = query.size.flatMap((s) => sizeLabels(s));
    const heights = query.height.flatMap(heightLabels);
    const productWhere: Prisma.ProductWhereInput = {
      AND: [
        base,
        query.gender.length ? { gender: { in: query.gender as ('female' | 'male' | 'unisex')[] } } : {},
        query.brand.length ? { brand: { slug: { in: query.brand } } } : {},
        query.specialty.length ? { specialties: { some: { specialtyId: { in: query.specialty } } } } : {},
      ],
    };
    // «Белый халат XL»: размер и цена — у белого варианта, и этот вариант — XL. Кроме товаров, где «белый» или «XL» — только слово
    // в названии. Цвет и размер, выбранные в фильтре, важнее названных в запросе
    const asked = found && !colors.length ? [found.exact, found.near] : [];
    const named = found && !sizes.length ? found.sizes : [];
    const except = (by: 'byColor' | 'bySize') => ({ productId: { in: found!.hits.filter((h) => !h[by]).map((h) => h.id) } });
    const ofAsked: Prisma.ProductVariantWhereInput = asked.flat().length ? { OR: [{ colorId: { in: asked.flat() } }, except('byColor')] } : {};
    // Фильтры по варианту: подходящий вариант должен быть в наличии.
    const from = query.priceFrom && Math.round(query.priceFrom * 100);
    const to = query.priceTo && Math.round(query.priceTo * 100);
    const variantWhere: Prisma.ProductVariantWhereInput = {
      available: { gt: 0 },
      ...(sizes.length ? { size: { in: sizes } } : {}),
      ...(colors.length ? { colorId: { in: colors } } : {}),
      ...(heights.length ? { heightRange: { in: heights } } : {}),
      AND: [
        ofAsked,
        named.length ? { OR: [{ size: { in: named } }, except('bySize')] } : {},
        // Цена — с учётом акции: у акционного варианта сравниваем salePrice.
        from || to ? { OR: [{ salePrice: null, price: range(from, to) }, { salePrice: range(from, to) }] } : {},
        sale ? { OR: [{ oldPrice: { not: null } }, { salePrice: { not: null } }] } : {},
      ],
    };
    // Названный размер — только у тех, кто по нему и найден: у «Модели 48» без такого размера карточка — по фильтрам
    const bySize = new Map(named.length ? found?.hits.flatMap((h): [string, string[]][] => (h.bySize ? [[h.id, named]] : [])) : []);
    // Набрали артикул размера — карточка того цвета, чей он
    const bySku = new Map(colors.length ? [] : found?.hits.flatMap((h): [string, string][] => (h.skuColor ? [[h.id, h.skuColor]] : [])));
    const filter: VariantFilter = { sizes, colors, heights, from, to, sale, asked, bySize, bySku };
    /** Вариант, который покажет карточка, если он есть: по его цене и сортируем */
    const shownFirst: Prisma.ProductVariantWhereInput[] = [
      ...(asked[0]?.length ? [{ colorId: { in: asked[0] } }] : []),
      ...(bySku.size ? [{ OR: [...bySku].map(([productId, colorId]) => ({ productId, colorId })) }] : []),
    ];

    // Порядок выдачи кэшируется на 30 с: страницы одного запроса листаются без повторного расчёта.
    const where: Prisma.ProductWhereInput = { AND: [productWhere, { variants: { some: variantWhere } }] };
    const listKey = `list:${JSON.stringify({ ...query, q: query.q && normalizeQuery(query.q), page: undefined, perPage: undefined, fit: undefined })}`;
    const fits = fit && (query.fit || !query.sort) ? await this.fitting(fit) : null;
    const suits = (id: string) => !query.fit || !fits || fits.has(id);
    let ids: string[];
    if (!query.sort) {
      // Порядок покупателя с анкетой считается поверх общего: в общий кэш его данные не попадают
      const places = await this.cached(listKey, 30, () => this.places(where, found));
      ids = arrange(places.filter((p) => suits(p.id)), fits);
    } else {
      const sort = query.sort;
      ids = (await this.cached(listKey, 30, () => (sort === 'new' || sort === 'popular' ? this.byDate(where, sort) : this.byPrice({ AND: [variantWhere, { product: productWhere }] }, shownFirst, sort)))).filter(suits);
      // «Мужской халат» по цене: сначала мужские, потом унисекс — иначе первыми идут одноразовые халаты для посетителей
      const forAll = new Set(found?.hits.filter((h) => h.forAll).map((h) => h.id));
      if (forAll.size) ids = [...ids.filter((id) => !forAll.has(id)), ...ids.filter((id) => forAll.has(id))];
    }
    return { base, scope, found, ofAsked, filter, ids };
  }

  /** Раз в сутки и вне версии каталога: иначе один просмотр или решение модератора сдвигали бы товары между страницами */
  private popularity() {
    const load = () => popularity(this.prisma);
    return process.env.CATALOG_CACHE === 'off' ? load() : this.remember(`catalog:popularity.${CATALOG_CACHE_FORMAT}:${rankingDay()}`, 86_400, load);
  }

  /** «Рекомендуемые» — общий порядок для всех покупателей; чередование поставщиков и анкета — в arrange */
  private async places(where: Prisma.ProductWhereInput, found: Found | null): Promise<Place[]> {
    const [rows, popular] = await Promise.all([this.newest(where), this.popularity()]);
    const rank = new Map(found?.hits.map((h) => [h.id, h.rank]));
    return rows
      .map((r) => ({ id: r.id, supplier: r.supplierId, rank: rank.get(r.id) ?? 0, score: recommendedScore(popular[r.id] ?? 0, r.publishedAt) }))
      .sort((a, b) => a.rank - b.rank || b.score - a.score)
      .map(({ score: _, ...p }) => p);
  }

  /** «Новинки» и «Популярные»: при равной популярности — сначала новые */
  private async byDate(where: Prisma.ProductWhereInput, sort: 'new' | 'popular') {
    const ids = (await this.newest(where)).map((r) => r.id);
    if (sort === 'new') return ids;
    const popular = await this.popularity();
    return ids.sort((a, b) => (popular[b] ?? 0) - (popular[a] ?? 0));
  }

  private newest(where: Prisma.ProductWhereInput) {
    return this.prisma.product.findMany({ where, select: { id: true, supplierId: true, publishedAt: true }, orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }] });
  }

  /** По минимальной цене с учётом акции; shownFirst — цвет из запроса: цена та же, что на карточке, — у варианта этого цвета, если он есть */
  private async byPrice(where: Prisma.ProductVariantWhereInput, shownFirst: Prisma.ProductVariantWhereInput[], sort: 'price_asc' | 'price_desc') {
    const minPrice = new Map<string, number>();
    for (const vw of [where, ...shownFirst.map((x) => ({ AND: [where, x] }))]) {
      // Минимум считается в базе: отдельно по вариантам без акции и с акцией
      const [plain, sale] = await Promise.all([
        this.prisma.productVariant.groupBy({ by: ['productId'], where: { AND: [vw, { salePrice: null }] }, _min: { price: true } }),
        this.prisma.productVariant.groupBy({ by: ['productId'], where: { AND: [vw, { salePrice: { not: null } }] }, _min: { salePrice: true } }),
      ]);
      const own = new Map(plain.map((r) => [r.productId, r._min.price!]));
      for (const r of sale) own.set(r.productId, Math.min(own.get(r.productId) ?? Infinity, r._min.salePrice!));
      for (const [id, price] of own) minPrice.set(id, price);
    }
    const dir = sort === 'price_asc' ? 1 : -1;
    return [...minPrice.entries()].sort((a, b) => dir * (a[1] - b[1]) || a[0].localeCompare(b[0])).map(([id]) => id);
  }

  /**
   * Товары, которые подходят покупателю, по всему каталогу — правило fitsProduct, посчитанное в базе: выгружать ради порядка
   * десятки тысяч вещей нельзя. Размеры и ростовки сравнивают те же функции, но по одному разу на каждое написание.
   */
  private async fitting(fit: FitContext): Promise<Set<string>> {
    const labels = await this.cached('labels', 60, () =>
      this.prisma.$queryRaw<{ size: string; heightRange: string | null }[]>`SELECT DISTINCT size, "heightRange" FROM product_variants WHERE available > 0`,
    );
    const heights = labels.filter((l) => heightGap(l.heightRange, fit.heightCm) === 0).map((l) => l.heightRange ?? '');
    const sizes = [...new Set(labels.map((l) => l.size))];
    const worn = [...Object.keys(CAPSULE_SLOTS), null].flatMap((slot) => {
      const { size, unknown } = fit.sizeFor(slot);
      return unknown ? [] : sizes.filter((s) => fitsSize(s, size)).map((s) => ({ slot: slot ?? '', size: s }));
    });
    const genders = fit.gender ? ['unisex', fit.gender] : ['unisex', 'female', 'male'];
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT p.id FROM products p
      WHERE p."moderationStatus" = 'published' AND p.gender::text = ANY(${genders})
        AND (NOT EXISTS (SELECT 1 FROM product_specialties s WHERE s."productId" = p.id)
          OR EXISTS (SELECT 1 FROM product_specialties s WHERE s."productId" = p.id AND s."specialtyId" = ANY(${fit.specialtyIds}::uuid[])))
        AND p.id IN (
          SELECT v."productId" FROM product_variants v
          JOIN products g ON g.id = v."productId"
          JOIN categories c ON c.id = g."categoryId"
          JOIN unnest(${worn.map((w) => w.slot)}::text[], ${worn.map((w) => w.size)}::text[]) AS w(slot, size) ON w.slot = COALESCE(c.slot, '') AND w.size = v.size
          WHERE v.available > 0 AND COALESCE(v."heightRange", '') = ANY(${heights})
        )`;
    return new Set(rows.map((r) => r.id));
  }

  async list(raw: CatalogQuery, fit: FitContext | null = null) {
    const query = cleanQuery(raw);
    const { base, scope, found, ofAsked, filter, ids: ordered } = await this.select(query, fit);
    const { perPage } = query;

    const total = ordered.length;
    const pages = Math.max(1, Math.ceil(total / perPage));
    const page = Math.min(pages, query.page);
    const pageIds = ordered.slice((page - 1) * perPage, page * perPage);

    // Цвет из фильтра отменяет названный в запросе — и в самих фильтрах тоже
    const facetKey = JSON.stringify({ category: query.category, q: query.q && normalizeQuery(query.q), picked: query.color.length > 0 || undefined });
    const [items, facets] = await Promise.all([this.cards(pageIds, filter, fit), this.cached(`facets:${facetKey}`, 120, () => this.facets(base, ofAsked))]);
    // Поиск ничего не нашёл на всей витрине (а не только с фильтрами) — в журнал пустых запросов и подсказка
    let didYouMean: string | null = null;
    if (found && total === 0 && !(await this.onShow(found))) {
      await this.logEmpty(query.q!).catch(() => undefined);
      didYouMean = await this.didYouMean(query.q!);
    }
    // Раздел без товаров и раздел, где ничего не подошло под фильтры, — разные ответы покупателю и поисковику
    const empty = total === 0 && scope.ids !== null && !(await this.prisma.product.count({ where: { AND: [visibleWhere(), { categoryId: { in: scope.ids } }] } }));
    return {
      /** «Возможно, вы искали…» — только при пустой выдаче поиска */
      didYouMean,
      category: scope.category && {
        name: scope.category.name,
        slug: scope.category.slug,
        empty,
        parent: scope.category.parent && { name: scope.category.parent.name, slug: scope.category.parent.slug },
        children: scope.category.children.map((c) => ({ name: c.name, slug: c.slug })),
      },
      total,
      page,
      pages,
      perPage,
      items,
      facets,
      /** Есть профиль для «Подходит вам» — можно включать фильтр «Только подходящее вам» */
      personal: fit !== null,
    };
  }

  /** Карточки в заданном порядке; цена — минимальная среди подходящих вариантов в наличии. */
  async cards(ids: string[], filter: VariantFilter = {}, fit: FitContext | null = null) {
    if (!ids.length) return [];
    const rows = await this.prisma.product.findMany({
      // Видимость проверяется заново: порядок выдачи мог прийти из кэша.
      where: { AND: [{ id: { in: ids } }, visibleWhere()] },
      include: {
        brand: { select: { name: true } },
        category: { select: { slot: true } },
        specialties: { select: { specialtyId: true } },
        media: PHOTOS,
        variants: { where: { available: { gt: 0 } }, include: { color: true, salePromotion: { select: { badge: true } } } },
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const ratings = await this.ratings(rows.map((r) => r.id));
    return ids
      .map((id) => byId.get(id))
      .filter((p): p is NonNullable<typeof p> => p !== undefined && p.variants.length > 0)
      .map((p) => {
        const matching = p.variants.filter((v) => matchesVariant(v, { ...filter, sizes: filter.bySize?.get(p.id) ?? filter.sizes }));
        const fitting = matching.length ? matching : p.variants;
        // Искали «белый халат» — показываем белый; нет точного цвета — близкий оттенок
        const asked = [[filter.bySku?.get(p.id) ?? ''], ...(filter.asked ?? [])].map((ids) => fitting.filter((v) => ids.includes(v.colorId))).find((list) => list.length);
        const pool = asked ?? fitting;
        const best = pool.reduce((a, b) => (effective(b) < effective(a) ? b : a));
        const price = shown(best);
        return {
          id: p.id,
          slug: p.slug,
          title: p.title,
          brand: p.brand.name,
          images: photosFor(p.media, best.colorId).slice(0, 2).map((m) => this.storage.publicUrl(thumbKey(m))),
          // Те же фото набором размеров для srcset
          photos: photosFor(p.media, best.colorId).slice(0, 2).map((m) => this.storage.cardSet(m.storageKey)).filter((x) => x !== null),
          price: price.price,
          oldPrice: price.oldPrice,
          sale: p.variants.some((v) => v.oldPrice != null || v.salePrice != null),
          promo: p.variants.find((v) => v.salePromotion)?.salePromotion?.badge ?? null,
          color: best.color.name,
          sizes: sizeSpan(pool.filter((v) => v.colorId === best.colorId).map((v) => v.size)),
          heightRange: best.heightRange,
          fits: fit ? fitsProduct(p, fit) : false,
          /** Средняя оценка и число одобренных отзывов; null — отзывов нет */
          rating: ratings.get(p.id) ?? null,
        };
      });
  }

  /** Средняя оценка и число одобренных отзывов по товарам — для карточек (без кэша: один groupBy по индексу) */
  async ratings(ids: string[]) {
    const out = new Map<string, { avg: number; count: number }>();
    if (!ids.length) return out;
    const rows = await this.prisma.review.groupBy({ by: ['productId'], where: { productId: { in: ids }, status: 'approved' }, _avg: { rating: true }, _count: { _all: true } });
    for (const r of rows) out.set(r.productId, { avg: Math.round((r._avg.rating ?? 0) * 10) / 10, count: r._count._all });
    return out;
  }

  /**
   * Сводка отзывов товара: средняя, число, распределение по звёздам, посадка, 5 свежих для микроразметки.
   * Кэшируется в версии каталога: одобрение и снятие отзыва (moderation.review.*) сбрасывают кэш.
   */
  reviewSummary(productId: string) {
    return this.cached(`reviews:${productId}`, 300, async () => {
      const where = { productId, status: 'approved' as const };
      const [byRating, byFit, latest] = await Promise.all([
        this.prisma.review.groupBy({ by: ['rating'], where, _count: { _all: true } }),
        this.prisma.review.groupBy({ by: ['fit'], where, _count: { _all: true } }),
        this.prisma.review.findMany({ where, orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }], take: 5, select: { authorName: true, rating: true, text: true, publishedAt: true } }),
      ]);
      const count = byRating.reduce((n, r) => n + r._count._all, 0);
      const sum = byRating.reduce((n, r) => n + r.rating * r._count._all, 0);
      const distribution = [5, 4, 3, 2, 1].map((stars) => ({ stars, count: byRating.find((r) => r.rating === stars)?._count._all ?? 0 }));
      const fit = { small: 0, true_to_size: 0, large: 0 } as Record<'small' | 'true_to_size' | 'large', number>;
      for (const f of byFit) fit[f.fit] = f._count._all;
      const top = (Object.entries(fit) as [keyof typeof fit, number][]).sort((a, b) => b[1] - a[1])[0];
      return {
        count,
        avg: count ? Math.round((sum / count) * 10) / 10 : null,
        distribution,
        fit,
        /** Преобладающая посадка — «Размер: в основном в размер» */
        fitMost: count && top[1] > 0 ? top[0] : null,
        latest: latest.map((r) => ({ author: r.authorName, rating: r.rating, text: r.text, publishedAt: r.publishedAt })),
      };
    });
  }

  /** Одобренные отзывы товара на витрине: по 10, свежие сверху; с фото и ответом продавца */
  async reviews(slug: string, pageParam?: string) {
    const p = await this.prisma.product.findFirst({ where: { AND: [{ slug }, listedWhere()] }, select: { id: true, supplier: { select: { legalName: true } } } });
    if (!p) throw new NotFoundException({ message: 'Товар не найден или снят с продажи' });
    const perPage = 10;
    const summary = await this.reviewSummary(p.id);
    const pages = Math.max(1, Math.ceil(summary.count / perPage));
    const page = Math.min(pages, int(pageParam, 1, 1_000_000));
    const rows = await this.prisma.review.findMany({
      where: { productId: p.id, status: 'approved' },
      orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }],
      skip: (page - 1) * perPage,
      take: perPage,
    });
    return {
      summary: { count: summary.count, avg: summary.avg, distribution: summary.distribution, fit: summary.fit, fitMost: summary.fitMost },
      page,
      pages,
      items: rows.map((r) => ({
        id: r.id,
        author: r.authorName,
        rating: r.rating,
        fit: r.fit,
        text: r.text,
        publishedAt: r.publishedAt,
        photos: r.photos.map((key) => ({ url: this.storage.publicUrl(key), image: this.storage.imageSet(key) })),
        reply: r.reply ? { text: r.reply, at: r.replyAt, seller: p.supplier.legalName } : null,
      })),
    };
  }

  /** Значения фильтров со счётчиками в пределах категории и поиска (ТЗ §4.4). */
  private async facets(base: Prisma.ProductWhereInput, ofAsked: Prisma.ProductVariantWhereInput) {
    // Размеры, ростовки и цены — того цвета, который назвали в запросе; сами цвета — все, что есть у найденных товаров
    const all: Prisma.ProductVariantWhereInput = { available: { gt: 0 }, product: base };
    const inStock: Prisma.ProductVariantWhereInput = { AND: [all, ofAsked] };
    const [sizes, colors, heights, brands, specialties, price, genders] = await Promise.all([
      this.prisma.productVariant.groupBy({ by: ['size'], where: inStock, _count: { productId: true } }),
      this.prisma.productVariant.groupBy({ by: ['colorId'], where: all, _count: { productId: true } }),
      this.prisma.productVariant.groupBy({ by: ['heightRange'], where: { AND: [inStock, { heightRange: { not: null } }] }, _count: { productId: true } }),
      this.prisma.product.groupBy({ by: ['brandId'], where: base, _count: { _all: true } }),
      this.prisma.productSpecialty.groupBy({ by: ['specialtyId'], where: { product: base }, _count: { _all: true } }),
      Promise.all([
        this.prisma.productVariant.aggregate({ where: { AND: [inStock, { salePrice: null }] }, _min: { price: true }, _max: { price: true } }),
        this.prisma.productVariant.aggregate({ where: { AND: [inStock, { salePrice: { not: null } }] }, _min: { salePrice: true }, _max: { salePrice: true } }),
      ]).then(([a, b]) => {
        const mins = [a._min.price, b._min.salePrice].filter((x): x is number => x != null);
        const maxs = [a._max.price, b._max.salePrice].filter((x): x is number => x != null);
        return { min: mins.length ? Math.min(...mins) : 0, max: maxs.length ? Math.max(...maxs) : 0 };
      }),
      this.prisma.product.groupBy({ by: ['gender'], where: base, _count: { _all: true } }),
    ]);
    const [colorRows, brandRows, specRows] = await Promise.all([
      this.prisma.color.findMany({ where: { id: { in: colors.map((c) => c.colorId) } } }),
      this.prisma.brand.findMany({ where: { id: { in: brands.map((b) => b.brandId) } } }),
      this.prisma.specialty.findMany({ where: { id: { in: specialties.map((s) => s.specialtyId) } } }),
    ]);
    const ru = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'ru');
    return {
      genders: genders.map((g) => ({ value: g.gender, count: g._count._all })),
      sizes: tally(sizes.map((s) => ({ value: s.size, count: s._count.productId })), sizesOf).sort((a, b) => sizeRank(a.value) - sizeRank(b.value)),
      heights: tally(heights.map((h) => ({ value: h.heightRange!, count: h._count.productId })), heightsOf).sort((a, b) => a.value.localeCompare(b.value)),
      colors: colorRows.map((c) => ({ id: c.id, name: c.name, hex: c.hex, count: colors.find((x) => x.colorId === c.id)!._count.productId })).sort(ru),
      brands: brandRows.map((b) => ({ slug: b.slug, name: b.name, count: brands.find((x) => x.brandId === b.id)!._count._all })).sort(ru),
      specialties: specRows.map((s) => ({ id: s.id, name: s.name, count: specialties.find((x) => x.specialtyId === s.id)!._count._all })).sort(ru),
      price,
    };
  }

  /** Страница товара. Раскупленный отдаётся целиком, с пометкой soldOut: купить его нельзя, подписаться на поступление — можно */
  async product(slug: string, fit: FitContext | null = null) {
    const p = await this.prisma.product.findFirst({
      where: { AND: [{ slug }, listedWhere()] },
      include: {
        brand: true,
        category: { include: { parent: true } },
        supplier: true,
        specialties: { include: { specialty: true } },
        media: { where: { approved: true, ...PLAYABLE }, orderBy: [{ isMain: 'desc' }, { position: 'asc' }] },
        variants: { include: { color: true, salePromotion: true } },
        articles: { where: { article: visibleContent }, include: { article: true }, take: 3 },
        collections: { where: { collection: filledCollection() }, include: { collection: { include: { _count: { select: { products: { where: { product: visibleWhere() } } } } } } }, take: 3 },
      },
    });
    if (!p) throw new NotFoundException({ message: 'Товар не найден или снят с продажи' });
    const variants = [...p.variants].sort((a, b) => sizeRank(a.size) - sizeRank(b.size));
    const promo = variants.find((v) => v.salePromotion)?.salePromotion;
    const recommended = fit ? { size: fit.sizeFor(p.category.slot).size, heightRange: fit.heightRange, heightCm: fit.heightCm } : null;
    const soldOut = !variants.some((v) => v.available > 0);
    const [reviews, filled] = await Promise.all([this.reviewSummary(p.id), soldOut ? this.filledSections() : []]);
    const similar = [p.category, p.category.parent].find((c) => filled.some((x) => x.id === c?.id));
    return {
      reviews,
      fits: fit ? fitsProduct(p, fit) : false,
      recommended,
      /** Опубликован, но ни одного варианта в наличии */
      soldOut,
      /** Куда вести за похожими с раскупленного: раздел, в котором есть что купить. null — такого нет */
      similar: similar ? { name: similar.name, slug: similar.slug } : null,
      id: p.id,
      slug: p.slug,
      title: p.title,
      brand: { name: p.brand.name, slug: p.brand.slug },
      sizeChart: (p.brand.sizeChart as unknown) ?? DEFAULT_SIZE_CHART,
      category: { name: p.category.name, slug: p.category.slug, slot: p.category.slot, parent: p.category.parent && { name: p.category.parent.name, slug: p.category.parent.slug } },
      gender: p.gender,
      fabric: p.fabric,
      treatment: p.treatment,
      washing: p.washing,
      description: p.description,
      externalId: p.externalId,
      specialties: p.specialties.map((s) => s.specialty.name),
      // Сведения о продавце обязательны для агрегатора (ЗоЗПП ст. 9).
      seller: { name: p.supplier.legalName, inn: p.supplier.inn, city: p.supplier.warehouseAddress?.split(',')[0]?.trim() || null, shipDays: p.supplier.shipDays },
      media: p.media.map((m) => ({
        id: m.id,
        type: m.type,
        colorId: m.colorId,
        url: this.storage.publicUrl(m.storageKey),
        thumbUrl: this.storage.publicUrl(m.type === 'photo' ? m.storageKey.replace(/\.webp$/, '_thumb.webp') : m.posterKey),
        posterUrl: this.storage.publicUrl(m.posterKey),
        // Наборы для srcset: большое фото — копии оригинала, превью в ленте — копии превью карточки
        image: m.type === 'photo' ? this.storage.imageSet(m.storageKey, m.width, m.height) : null,
        thumb: m.type === 'photo' ? this.storage.cardSet(m.storageKey) : null,
      })),
      promo: promo ? { name: promo.name, badge: promo.badge, endsAt: promo.endsAt } : null,
      variants: variants.map((v) => ({ id: v.id, sku: v.sku, size: v.size, heightRange: v.heightRange, supplierSize: v.supplierSize, color: { id: v.color.id, name: v.color.name, hex: v.color.hex }, ...shown(v), stock: v.available })),
      articles: p.articles.map((a) => ({ slug: a.article.slug, title: a.article.title, lead: a.article.lead, coverUrl: this.storage.publicUrl(a.article.coverKey), cover: this.storage.imageSet(a.article.coverKey) })),
      collections: p.collections.map((c) => ({ slug: c.collection.slug, title: c.collection.title, coverUrl: this.storage.publicUrl(c.collection.coverKey), cover: this.storage.imageSet(c.collection.coverKey), count: c.collection._count.products })),
    };
  }

  /**
   * Доставка на странице товара: тарифы СДЭК от склада поставщика до города покупателя по весу и габаритам
   * выбранного варианта (без варианта — первого в наличии); к срокам прибавляется срок отгрузки поставщика.
   * Цены — в копейках.
   */
  async deliveryEstimate(slug: string, variantId: string | undefined, cityCode: number) {
    const p = await this.prisma.product.findFirst({
      where: { AND: [{ slug }, visibleWhere()] },
      select: { supplier: { select: { cdekCityCode: true, shipDays: true, warehouseAddress: true } }, variants: { select: { id: true, available: true, price: true, salePrice: true, weightG: true, lengthMm: true, widthMm: true, heightMm: true } } },
    });
    if (!p) throw new NotFoundException({ message: 'Товар не найден или снят с продажи' });
    const v = (variantId && p.variants.find((x) => x.id === variantId)) || p.variants.find((x) => x.available > 0) || p.variants[0];
    const from = p.supplier.warehouseAddress?.split(',')[0]?.trim() || null;
    const none = { from, pvz: null, courier: null, periodMin: null, periodMax: null };
    if (!p.supplier.cdekCityCode || !v) return none;
    const est = await this.delivery.estimate(p.supplier.cdekCityCode, cityCode, parcelOf([{ ...v, qty: 1, price: effective(v) }])).catch(() => null);
    if (!est) return none;
    const ship = p.supplier.shipDays;
    const opt = (q: { price: number; periodMin: number; periodMax: number } | null) => q && { price: q.price, periodMin: q.periodMin + ship, periodMax: q.periodMax + ship };
    const opts = [opt(est.pvz), opt(est.courier)].filter((x): x is NonNullable<typeof x> => x !== null);
    return {
      from,
      pvz: opt(est.pvz),
      courier: opt(est.courier),
      periodMin: opts.length ? Math.min(...opts.map((o) => o.periodMin)) : null,
      periodMax: opts.length ? Math.max(...opts.map((o) => o.periodMax)) : null,
    };
  }

  /** Подсказки поиска: товары, категории, бренды (ТЗ §4.1). */
  async suggest(q: string) {
    const term = q.trim();
    if (term.length < 2) return { products: [], categories: [], brands: [] };
    const alt = swapLayout(term);
    const { ids, filter } = await this.select(cleanQuery({ q: term }), null);
    const filled = (await this.filledSections()).map((c) => c.slug);
    const [products, categories, brands] = await Promise.all([
      this.cards(ids.slice(0, 6), filter),
      this.prisma.category.findMany({ where: { slug: { in: filled }, OR: [{ name: { contains: term, mode: 'insensitive' } }, { name: { contains: alt, mode: 'insensitive' } }] }, take: 4 }),
      this.prisma.brand.findMany({ where: { products: { some: visibleWhere() }, OR: [{ name: { contains: term, mode: 'insensitive' } }, { name: { contains: alt, mode: 'insensitive' } }] }, take: 4 }),
    ]);
    return {
      products: products.map((p) => ({ slug: p.slug, title: p.title, brand: p.brand, color: p.color, price: p.price, image: p.images[0] ?? null, imageSet: p.photos[0] ?? null })),
      categories: categories.map((c) => ({ name: c.name, slug: c.slug })),
      brands: brands.map((b) => ({ name: b.name, slug: b.slug })),
    };
  }

  /** Меню шапки без пунктов, ведущих в пустые и удалённые разделы. В настройках они остаются: появятся товары — появится и пункт */
  async menu() {
    const [menu, filled] = await Promise.all([this.cached('menu', 300, async () => (await this.settings.storefront()).menu), this.filledSections()]);
    return menu.filter(({ href }) => {
      const slug = menuSection(href);
      return !slug || filled.some((c) => c.slug === slug);
    });
  }

  /** Главная (ТЗ §4.2): «Хиты недели» — пока свежие публикации; по продажам — после этапа 4. */
  async home(fit: FitContext | null = null) {
    // Состав главной кэшируется на минуту; карточки (цены, остатки, «Подходит вам») — всегда свежие.
    const layout = await this.cached('home', 60, async () => {
      const sf = await this.settings.storefront();
      const visibleIds = async (ids: string[]) => {
        if (!ids.length) return [];
        const ok = new Set((await this.prisma.product.findMany({ where: { AND: [visibleWhere(), { id: { in: ids } }] }, select: { id: true } })).map((x) => x.id));
        return ids.filter((id) => ok.has(id));
      };
      // «Хиты недели» (ТЗ §4.2): закреплённые редактором, иначе — продажи за 7 дней, добираем новинками
      let hitIds = await visibleIds(sf.hitsProductIds);
      if (!hitIds.length) {
        const sold = await this.prisma.$queryRaw<{ productId: string }[]>`
          SELECT v."productId" FROM shipment_items si
          JOIN product_variants v ON v.id = si."variantId"
          JOIN shipments sh ON sh.id = si."shipmentId"
          WHERE sh."paidAt" > now() - interval '7 days' AND sh.status NOT IN ('cancelled', 'rejected')
          GROUP BY v."productId" ORDER BY sum(si.qty - si."returnedQty") DESC LIMIT 15`;
        hitIds = await visibleIds(sold.map((x) => x.productId));
      }
      if (hitIds.length < 10) {
        const fresh = await this.prisma.product.findMany({ where: { AND: [visibleWhere(), { id: { notIn: hitIds } }] }, orderBy: { publishedAt: 'desc' }, select: { id: true }, take: 10 - hitIds.length });
        hitIds = [...hitIds, ...fresh.map((x) => x.id)];
      }
      const capsuleIds = await visibleIds(sf.capsuleOfWeek.productIds);
      const hits = hitIds.map((id) => ({ id }));
      // Раздел акций на главной (ТЗ §7.7): идущие акции с флагом onHomepage и их товары.
      const now = new Date();
      const promos = await this.prisma.promotion.findMany({ where: { onHomepage: true, startsAt: { lte: now }, endsAt: { gt: now } }, orderBy: { endsAt: 'asc' }, take: 2 });
      const promotions = [];
      for (const p of promos) {
        const ids = await this.prisma.product.findMany({ where: { AND: [visibleWhere(), { variants: { some: { salePromotionId: p.id, available: { gt: 0 } } } }] }, select: { id: true }, take: 8 });
        if (ids.length) promotions.push({ name: p.name, badge: p.badge, description: p.description, endsAt: p.endsAt, ids: ids.map((x) => x.id) });
      }
      return { hits: hits.map((h) => h.id), promotions, hero: sf.hero, premium: sf.premium, capsule: capsuleIds.length >= 2 ? { title: sf.capsuleOfWeek.title, text: sf.capsuleOfWeek.text, ids: capsuleIds } : null };
    });
    const promotions = [];
    for (const { ids, ...p } of layout.promotions) promotions.push({ ...p, items: await this.cards(ids, undefined, fit) });
    return {
      hits: await this.cards(layout.hits, undefined, fit),
      promotions,
      hero: layout.hero,
      premium: layout.premium,
      capsuleOfWeek: layout.capsule && { title: layout.capsule.title, text: layout.capsule.text, items: await this.cards(layout.capsule.ids, undefined, fit) },
    };
  }

  /** Варианты для корзины гостя (ТЗ §6.1): актуальные цена и остаток. */
  async variants(ids: string[]) {
    if (!ids.length) return [];
    const rows = await this.prisma.productVariant.findMany({
      where: { id: { in: ids.slice(0, 100) }, product: visibleWhere() },
      include: { color: true, product: { include: { brand: true, supplier: true, media: PHOTOS } } },
    });
    return rows.map((v) => ({
      id: v.id,
      sku: v.sku,
      size: v.size,
      heightRange: v.heightRange,
      color: v.color.name,
      ...shown(v),
      stock: v.available,
      product: { slug: v.product.slug, title: v.product.title, brand: v.product.brand.name, supplier: v.product.supplier.legalName, image: this.storage.publicUrl(thumbKey(photosFor(v.product.media, v.colorId)[0])), imageSet: this.storage.cardSet(photosFor(v.product.media, v.colorId)[0]?.storageKey) },
    }));
  }

  async sitemap() {
    const [pages, filled] = await Promise.all([
      this.cached('sitemap', 60, async () => {
        const [products, articles, collections] = await Promise.all([
          this.prisma.product.findMany({ where: visibleWhere(), select: { slug: true, updatedAt: true } }),
          this.prisma.article.findMany({ where: visibleContent, select: { slug: true, updatedAt: true } }),
          this.prisma.collection.findMany({ where: filledCollection(), select: { slug: true, updatedAt: true } }),
        ]);
        return { products, articles, collections };
      }),
      this.filledSections(),
    ]);
    return { ...pages, categories: filled.map((c) => ({ slug: c.slug })) };
  }
}

/**
 * Найденное по строке: byColor, bySize — у товара есть в наличии названный цвет, размер (и набранное число — не имя модели);
 * forAll — просили женское или мужское, а это унисекс; skuColor — цвет вещи, артикул которой набрали; exact и near — сам
 * названный цвет и близкие оттенки, sizes — названные размеры
 */
type Found = { hits: { id: string; rank: number; byColor: boolean; bySize: boolean; forAll: boolean; skuColor: string | null }[]; exact: string[]; near: string[]; sizes: string[] };

/**
 * asked — цвет из поискового запроса, от точного к близким, bySku — цвет товара, чей артикул набрали: товар без него не отсеивается,
 * но если он есть, карточка показывает его. bySize — размеры из запроса для товаров, найденных по размеру
 */
type VariantFilter = { bySku?: Map<string, string>; bySize?: Map<string, string[]>; sizes?: string[]; colors?: string[]; heights?: string[]; from?: number; to?: number; sale?: boolean; asked?: string[][] };
const range = (from?: number, to?: number) => ({ ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) });

function matchesVariant(v: { size: string; colorId: string; heightRange: string | null; price: number; oldPrice: number | null; salePrice: number | null; available: number }, f: VariantFilter) {
  const inList = (list: string[] | undefined, value: string | null) => !list?.length || list.includes(value ?? '');
  const price = effective(v);
  return (
    v.available > 0 &&
    inList(f.sizes, v.size) &&
    inList(f.colors, v.colorId) &&
    inList(f.heights, v.heightRange) &&
    (!f.from || price >= f.from) &&
    (!f.to || price <= f.to) &&
    (!f.sale || v.oldPrice != null || v.salePrice != null)
  );
}
