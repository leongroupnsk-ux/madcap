import type { ModerationStatus } from '@prisma/client';
import type { Payload } from './validate';

export type CatalogVariant = { id: string; sku: string; fromFeed: boolean; movedToId: string | null };
/** root — раздел верхнего уровня: «Халаты» и «Халаты / Женские» — одно и то же */
export type CatalogProduct = { id: string; externalId: string | null; title: string; status: ModerationStatus; root: string; manualOverride: boolean; autoHidden: boolean; variants: CatalogVariant[] };

export type Relink = {
  /** Карточка та же, сменился только артикул модели */
  renamed: { product: CatalogProduct; externalId: string }[];
  /**
   * Вещь теперь в другой модели. now — перенести сразу; иначе новая карточка ещё не на витрине, и до публикации вещь
   * продаётся в прежней. to пусто — карточки ещё нет
   */
  moved: { externalId: string; sku: string; from: CatalogProduct; to?: CatalogProduct; variant: CatalogVariant; now: boolean }[];
  /** Такой же SKU у другого товара, и та же ли это вещь — неизвестно */
  twins: { externalId: string; sku: string; other: CatalogProduct }[];
  /** Остатки из строк с ошибками: вещь → число */
  stocks: { id: string; stock: number }[];
};

/** «1», «L», «48» бывают у любой модели: совпадение таких SKU ничего не доказывает */
const telling = (sku: string) => sku.length >= 5;
const onSale = (p: CatalogProduct | undefined) => p?.status === 'published' || p?.status === 'hidden';
type Holder<V extends CatalogVariant = CatalogVariant> = { product: Omit<CatalogProduct, 'variants'>; variant: V };
/** Вещь каталога с тем же SKU — та же самая? */
const sameThing = (feed: boolean, { product, variant }: Holder, root: string | undefined) => (feed && variant.fromFeed) || (telling(variant.sku) && product.root === root);
/** Две строки одной вещи: одна ждёт публикации карточки, где лежит другая */
const pair = (a: Holder, b: Holder) => a.variant.movedToId === b.product.id || b.variant.movedToId === a.product.id;

/**
 * Те же вещи под другими артикулами: поставщик переехал на другую платформу, разделил модель по цветам, склеил две в
 * одну, завёл карточки вручную, а потом подключил фид. Ошибка дорога в обе стороны: принять чужую вещь за свою — фото
 * халата с ценой костюма, не узнать свою — продать её дважды. Поэтому нужны доказательства.
 *
 * Фид полный, и SKU в нём не повторяются: вещь, которую ведёт фид, узнаём по SKU. Карточку, заведённую вручную или
 * файлом, — только по длинному SKU и тому же разделу. Файл бывает частичным: чего в нём нет, о том он молчит.
 *
 * Только расчёт: проверка импорта показывает то же, что потом сделает запись.
 */
export function relink(feed: boolean, p: Pick<Payload, 'groups' | 'stocks' | 'models' | 'present'>, catalog: CatalogProduct[], rootOf: (categoryId: string) => string): Relink {
  const out: Relink = { renamed: [], moved: [], twins: [], stocks: [] };
  const rows = new Map<string, Set<string>>();
  const row = (externalId: string, sku: string) => rows.set(externalId, (rows.get(externalId) ?? new Set()).add(sku));
  for (const g of p.groups) for (const v of g.variants) row(g.externalId, v.sku);
  for (const s of p.stocks) row(s.externalId, s.sku);
  const models = new Set(p.models);
  const present = new Set(p.present);
  const cards = new Map(catalog.filter((x) => x.externalId).map((x) => [x.externalId!, x]));
  const holders = new Map<string, { product: CatalogProduct; variant: CatalogVariant }[]>();
  for (const product of catalog) for (const variant of product.variants) holders.set(variant.sku, [...(holders.get(variant.sku) ?? []), { product, variant }]);
  const listed = (x: CatalogProduct) => !!x.externalId && models.has(x.externalId);
  const same = (product: CatalogProduct, variant: CatalogVariant, categoryId: string) => sameThing(feed, { product, variant }, rootOf(categoryId));

  // ── сменился артикул модели
  const pairs: { product: CatalogProduct; externalId: string; shared: number }[] = [];
  for (const g of p.groups) {
    if (cards.has(g.externalId)) continue;
    const skus = rows.get(g.externalId)!;
    for (const product of new Set([...skus].flatMap((s) => (holders.get(s) ?? []).map((h) => h.product)))) {
      if (listed(product)) continue;
      const shared = product.variants.filter((v) => skus.has(v.sku) && same(product, v, g.categoryId)).length;
      // Фид: большая часть того, что от карточки осталось. Файл: ровно те же вещи — недостающие могли просто не выгрузить
      const enough = feed ? shared * 2 >= product.variants.filter((v) => present.has(v.sku)).length : shared === Math.max(product.variants.length, skus.size);
      if (shared && enough) pairs.push({ product, externalId: g.externalId, shared });
    }
  }
  const kept = new Set<CatalogProduct>();
  // Карточка на витрине — первой: брошенный черновик с теми же SKU не должен вытеснить её вместе с отзывами и фото, а
  // снятая — увести с витрины то, что продаётся
  const place = ({ product: { status } }: (typeof pairs)[number]) => (status === 'published' ? 0 : status === 'hidden' ? 2 : 1);
  for (const { product, externalId } of pairs.sort((a, b) => place(a) - place(b) || b.shared - a.shared)) {
    if (kept.has(product) || cards.has(externalId)) continue;
    kept.add(product);
    cards.set(externalId, product);
    out.renamed.push({ product, externalId });
  }

  // ── вещь в другой модели
  for (const g of p.groups) {
    const card = cards.get(g.externalId);
    for (const { sku } of g.variants) {
      for (const { product: from, variant } of holders.get(sku) ?? []) {
        if (from === card) continue;
        // SKU в файле один раз — здесь. Прежняя модель тоже в файле, но уже без него; или её нет, а фид — полный
        const left = feed || kept.has(from) || listed(from);
        const own = card?.variants.find((v) => v.sku === sku);
        // Переезд продолжается — или его отменили: вещь снова в прежней карточке, а копия осталась в новой
        const copy = card && (variant.movedToId === card.id || own?.movedToId === from.id);
        if ((left && same(from, variant, g.categoryId)) || copy) out.moved.push({ externalId: g.externalId, sku, from, to: card, variant, now: onSale(card) || from.status !== 'published' });
        else if (!own) out.twins.push({ externalId: g.externalId, sku, other: from });
      }
    }
  }

  // ── строка с ошибкой, но вещь уже в каталоге: остаток из неё берём, иначе продавали бы то, чего нет
  for (const { externalId, sku, stock } of p.stocks) {
    const card = cards.get(externalId);
    const all = holders.get(sku) ?? [];
    const main = all.find((h) => h.product === card) ?? (feed ? all.filter((h) => h.variant.fromFeed).sort((a, b) => Number(b.product.status === 'published') - Number(a.product.status === 'published'))[0] : undefined);
    if (!main) continue;
    for (const h of all) if (h === main || pair(h, main)) out.stocks.push({ id: h.variant.id, stock });
  }
  return out;
}

export type KnownVariant = CatalogVariant & { price: number; stock: number; refusedStock: number | null; stockAt: Date | null };
/** price — цена на витрине; у черновика её нет. newer — остаток сообщили позже, чем сделана выгрузка */
export type Known = { price: number | null; refused: number | null; stock: number; newer: boolean };

/**
 * Что уже известно о вещи из строки: с какой ценой сравнить новую и был ли отказ. Ищем её так же, как запись, — иначе
 * опечатка в цене прошла бы мимо проверки прямо на витрину: у вещи, которая ждёт новую карточку, у карточки,
 * заведённой вручную, у модели с новым артикулом.
 */
export function knownBy(feed: boolean, catalog: (Omit<CatalogProduct, 'variants'> & { variants: KnownVariant[] })[], rootOf: (categoryId: string) => string, at: Date) {
  const holders = new Map<string, Holder<KnownVariant>[]>();
  for (const product of catalog) for (const variant of product.variants) holders.set(variant.sku, [...(holders.get(variant.sku) ?? []), { product, variant }]);
  const rank = ({ product: { status } }: Holder) => (status === 'published' ? 0 : status === 'hidden' ? 1 : 2);
  return (externalId: string, sku: string, categoryId?: string): Known | undefined => {
    const all = holders.get(sku) ?? [];
    const own = all.find((h) => h.product.externalId === externalId);
    const root = categoryId && rootOf(categoryId);
    const [main, ...rest] = all.filter((h) => h === own || (own && pair(h, own)) || sameThing(feed, h, root)).sort((a, b) => rank(a) - rank(b) || Number(b === own) - Number(a === own));
    if (!main) return undefined;
    const refused = [main, ...rest].map((h) => h.variant.refusedStock).filter((x) => x !== null);
    return { price: rank(main) < 2 ? main.variant.price : null, refused: refused.length ? Math.max(...refused) : null, stock: main.variant.stock, newer: !!main.variant.stockAt && main.variant.stockAt > at };
  };
}

const words = (s: string) => s.toLowerCase().replace(/ё/g, 'е').split(/[^a-zа-я0-9]+/).filter(Boolean);
/** «медицинский», «женский» есть у половины каталога и о товаре не говорят */
const COMMON = /^(?:мед|жен|муж|унисекс|для)|^.{1,2}$/;

/**
 * Под прежними номерами теперь другие товары: новая платформа поставщика раздала их заново, и карточка халата
 * продавала бы костюм. Признак — у модели другие и раздел, и название сразу; сменилось что-то одно — это правка.
 * Если прежний и артикул модели, товар мог просто получить новое имя, поэтому в названии не должно остаться ничего общего.
 */
export function replaced(link: Relink, groups: Payload['groups'], catalog: CatalogProduct[], rootOf: (categoryId: string) => string): { id: string; categoryId: string; was: string; now: string }[] {
  const byId = new Map(groups.map((g) => [g.externalId, g]));
  const out = new Map<string, ReturnType<typeof replaced>[number]>();
  const look = (externalId: string, c: CatalogProduct | undefined, sameModel = false) => {
    const g = byId.get(externalId)!;
    // Пустая карточка ни при чём — если только мы сами не вернём её на витрину вместе с вещью (reopenEmpty)
    if (!c || !onSale(c) || (!c.variants.length && !c.autoHidden) || c.root === rootOf(g.categoryId)) return;
    const [was, now] = [words(c.title), words(g.title)];
    if (was.join() === now.join() || (sameModel && was.some((w) => !COMMON.test(w) && now.includes(w)))) return;
    out.set(`${c.id} ${externalId}`, { id: c.id, categoryId: g.categoryId, was: c.title, now: g.title });
  };
  for (const { product, externalId } of link.renamed) look(externalId, product);
  // Вещь, которая уже ждёт новую карточку, поставщик подтвердил в прошлый раз
  for (const m of link.moved) if (!(m.to && m.variant.movedToId === m.to.id)) for (const c of [m.from, m.to]) look(m.externalId, c);
  // Название, которое поставщик написал в карточке сам, с фидом и не должно совпадать
  for (const c of catalog) if (c.externalId && byId.has(c.externalId) && !c.manualOverride) look(c.externalId, c, true);
  return [...out.values()];
}
