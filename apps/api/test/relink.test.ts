import { describe, expect, it } from 'vitest';
import { knownBy, relink, replaced, type CatalogProduct } from '../src/import/relink';

type Row = [model: string, skus: string[], category?: string];
const card = (externalId: string | null, skus: string[], o: { status?: CatalogProduct['status']; root?: string; hand?: boolean } = {}): CatalogProduct => ({
  id: externalId ?? `card-${skus[0]}`, externalId, title: `Товар ${externalId ?? skus[0]}`, status: o.status ?? 'published', root: o.root ?? 'Халаты', manualOverride: false, autoHidden: false,
  variants: skus.map((sku) => ({ id: `${externalId ?? 'card'}/${sku}`, sku, fromFeed: !o.hand, movedToId: null })),
});
/** bad — строки с ошибками: «модель/SKU» → остаток */
const run = (feed: boolean, rows: Row[], catalog: CatalogProduct[], bad: Record<string, number> = {}) => {
  const stocks = Object.entries(bad).map(([k, stock]) => ({ externalId: k.split('/')[0], sku: k.split('/')[1], stock }));
  const groups = rows.map(([externalId, skus, categoryId = 'Халаты']) => ({ externalId, categoryId, variants: skus.map((sku) => ({ sku })) })) as never;
  const r = relink(feed, { groups, stocks, models: [...rows.map((x) => x[0]), ...stocks.map((s) => s.externalId)], present: [...rows.flatMap((x) => x[1]), ...stocks.map((s) => s.sku)] }, catalog, (id) => id);
  return {
    renamed: r.renamed.map((x) => `${x.product.id} → ${x.externalId}`),
    moved: r.moved.map((m) => `${m.variant.id} → ${m.externalId}${m.now ? '' : ' (ждёт)'}`).sort(),
    twins: r.twins.map((t) => `${t.externalId}/${t.sku} ~ ${t.other.id}`),
    stocks: Object.fromEntries(r.stocks.map((s) => [s.id, s.stock])),
  };
};
const nothing = { renamed: [], moved: [], twins: [], stocks: {} };

describe('импорт: та же вещь или другая', () => {
  it('фид: сменился только артикул модели — карточка прежняя', () => {
    expect(run(true, [['NEW', ['A', 'B']]], [card('OLD', ['A', 'B'])])).toEqual({ ...nothing, renamed: ['OLD → NEW'] });
    // Строка с ошибкой — тоже доказательство: вещь в фиде есть
    expect(run(true, [['NEW', ['A']]], [card('OLD', ['A', 'B'])], { 'NEW/B': 3 })).toEqual({ ...nothing, renamed: ['OLD → NEW'], stocks: { 'OLD/B': 3 } });
    // Часть вещей снята с продажи
    expect(run(true, [['NEW', ['A', 'D']]], [card('OLD', ['A', 'B', 'C'])]).renamed).toEqual(['OLD → NEW']);
  });

  it('фид: одна общая вещь из трёх не превращает карточку в другой товар', () => {
    expect(run(true, [['N1', ['A', 'X', 'Y']], ['N2', ['B', 'C']]], [card('OLD', ['A', 'B', 'C'])])).toEqual({ ...nothing, renamed: ['OLD → N2'], moved: ['OLD/A → N1 (ждёт)'] });
    // Прежняя модель на месте — переехала только вещь
    expect(run(true, [['OLD', ['A', 'B']], ['N1', ['C']]], [card('OLD', ['A', 'B', 'C'])])).toEqual({ ...nothing, moved: ['OLD/C → N1 (ждёт)'] });
  });

  it('переезд в карточку на витрине — сразу; в ещё не опубликованную — после публикации', () => {
    const old = card('OLD', ['A', 'B']);
    const feed: Row[] = [['OLD', ['A']], ['NEW', ['B', 'C']]];
    expect(run(true, feed, [old, card('NEW', ['C'])]).moved).toEqual(['OLD/B → NEW']);
    expect(run(true, feed, [old, card('NEW', ['C'], { status: 'hidden' })]).moved).toEqual(['OLD/B → NEW']);
    expect(run(true, feed, [old, card('NEW', ['C'], { status: 'pending' })]).moved).toEqual(['OLD/B → NEW (ждёт)']);
    // Прежняя сама не на витрине — ждать нечего
    expect(run(true, feed, [card('OLD', ['A', 'B'], { status: 'draft' }), card('NEW', ['C'], { status: 'draft' })]).moved).toEqual(['OLD/B → NEW']);
  });

  it('карточка, заведённая вручную: узнаём по длинному SKU в том же разделе, а «M» и чужой раздел — другой товар', () => {
    expect(run(true, [['G', ['DOC-48']]], [card(null, ['DOC-48'], { hand: true })])).toEqual({ ...nothing, renamed: ['card-DOC-48 → G'] });
    expect(run(true, [['G', ['M']]], [card(null, ['M'], { hand: true })])).toEqual({ ...nothing, twins: ['G/M ~ card-M'] });
    expect(run(true, [['G', ['DOC-48'], 'Обувь']], [card(null, ['DOC-48'], { hand: true })])).toEqual({ ...nothing, twins: ['G/DOC-48 ~ card-DOC-48'] });
  });

  it('файл бывает частичным: чего в нём нет, о том он молчит', () => {
    const old = card('OLD', ['DOC-48', 'DOC-50'], { hand: true });
    expect(run(false, [['NEW', ['DOC-48']]], [old])).toEqual({ ...nothing, twins: ['NEW/DOC-48 ~ OLD'] });
    expect(run(false, [['NEW', ['DOC-48', 'DOC-50']]], [old])).toEqual({ ...nothing, renamed: ['OLD → NEW'] });
    // Прежняя модель тоже в файле, но уже без этой вещи
    expect(run(false, [['OLD', ['DOC-50']], ['NEW', ['DOC-48']]], [old])).toEqual({ ...nothing, moved: ['OLD/DOC-48 → NEW (ждёт)'] });
  });

  it('карточка на витрине важнее брошенного черновика с теми же SKU, даже если в черновике их больше', () => {
    const live = card(null, ['DOC-48'], { hand: true });
    const draft = { ...card(null, ['DOC-48', 'DOC-50'], { hand: true, status: 'draft' }), id: 'draft' };
    for (const all of [[draft, live], [live, draft]]) expect(run(true, [['G', ['DOC-48', 'DOC-50']]], all).renamed).toEqual(['card-DOC-48 → G']);
    // Старую карточку поставщик снял и завёл новую: фид ведёт ту, что продаётся или ждёт модерации, а не снятую
    const old = { ...card(null, ['DOC-48', 'DOC-50', 'DOC-52'], { hand: true, status: 'hidden' }), id: 'old' };
    for (const status of ['published', 'pending'] as const)
      for (const flip of [false, true]) {
        const now = { ...card(null, ['DOC-48', 'DOC-50'], { hand: true, status }), id: 'now' };
        expect(run(true, [['G', ['DOC-48', 'DOC-50', 'DOC-52']]], flip ? [now, old] : [old, now]).renamed).toEqual(['now → G']);
      }
  });

  it('вещь, которая ждёт публикации новой карточки, — одна и та же в обеих: переезд продолжается, остаток из ошибочной строки идёт обеим', () => {
    const old = card('OLD', ['A', 'B']);
    old.variants[1].movedToId = 'NEW';
    const draft = card('NEW', ['B'], { status: 'pending' });
    expect(run(false, [['NEW', ['B']]], [old, draft]).moved).toEqual(['OLD/B → NEW (ждёт)']);
    expect(run(true, [['OLD', ['A']]], [old, draft], { 'NEW/B': 1 }).stocks).toEqual({ 'NEW/B': 1, 'OLD/B': 1 });
  });

  it('поставщик передумал, и вещь снова в прежней модели: копия из неопубликованной карточки возвращается в неё', () => {
    const old = card('OLD', ['A', 'B']);
    old.variants[1].movedToId = 'NEW';
    const draft = card('NEW', ['B'], { status: 'pending', hand: true });
    expect(run(true, [['OLD', ['A', 'B']]], [old, draft])).toEqual({ ...nothing, moved: ['NEW/B → OLD'] });
    expect(run(false, [['OLD', ['A', 'B']]], [old, draft])).toEqual({ ...nothing, moved: ['NEW/B → OLD'] });
  });

  it('под прежними SKU другие товары: сменились и раздел, и название; одно из двух — обычная правка', () => {
    const swapped = (rows: [model: string, title: string, category: string, skus: string[]][], catalog: CatalogProduct[]) => {
      const groups = rows.map(([externalId, title, categoryId, skus]) => ({ externalId, title, categoryId, variants: skus.map((sku) => ({ sku })) })) as never;
      const link = relink(true, { groups, stocks: [], models: rows.map((r) => r[0]), present: rows.flatMap((r) => r[3]) }, catalog, (id) => id);
      return replaced(link, groups, catalog, (id) => id).map((x) => `${x.was} → ${x.now}`);
    };
    const old = { ...card('OLD', ['1', '2']), title: 'Халат «Анна»' };
    expect(swapped([['N', 'Костюм «Борис»', 'Костюмы', ['1', '2']]], [old])).toEqual(['Халат «Анна» → Костюм «Борис»']);
    expect(swapped([['N', 'Халат Анна', 'Костюмы', ['1', '2']]], [old])).toEqual([]);
    expect(swapped([['N', 'Халат «Анна» белый', 'Халаты', ['1', '2']]], [old])).toEqual([]);
    // Черновик покупатели не видят — пусть меняется
    expect(swapped([['N', 'Костюм «Борис»', 'Костюмы', ['1', '2']]], [{ ...old, status: 'draft' }])).toEqual([]);
    // Номера раздали заново по кругу: обе модели на месте, а вещи в них поменялись местами
    const suit = { ...card('S', ['3', '4'], { root: 'Костюмы' }), title: 'Костюм «Борис»' };
    expect(swapped([['OLD', 'Халат «Анна»', 'Халаты', ['3', '4']], ['S', 'Костюм «Борис»', 'Костюмы', ['1', '2']]], [old, suit]).sort()).toEqual(['Костюм «Борис» → Халат «Анна»', 'Халат «Анна» → Костюм «Борис»']);
    // Прежний и артикул модели (в фиде нет group_id, и он равен SKU): общего в названии ничего — другой товар
    const one = { ...card('1', ['1']), title: 'Халат медицинский «Анна»' };
    expect(swapped([['1', 'Костюм медицинский «Борис»', 'Костюмы', ['1']]], [one])).toEqual(['Халат медицинский «Анна» → Костюм медицинский «Борис»']);
    expect(swapped([['1', 'Платье-халат «Анна»', 'Платья', ['1']]], [one])).toEqual([]);
    expect(swapped([['1', 'Костюм медицинский «Борис»', 'Костюмы', ['1']]], [{ ...one, manualOverride: true }])).toEqual([]);
    // Карточка опустела, и мы сняли её сами: с новой вещью она вернулась бы на витрину. Снятая поставщиком не вернётся
    const empty = { ...one, variants: [], status: 'hidden' as const };
    expect(swapped([['1', 'Костюм «Борис»', 'Костюмы', ['9']]], [{ ...empty, autoHidden: true }])).toHaveLength(1);
    expect(swapped([['1', 'Костюм «Борис»', 'Костюмы', ['9']]], [empty])).toEqual([]);
    // Вещь уже ждёт новую карточку: об этом поставщика уже спрашивали
    const waiting = { ...old, variants: old.variants.map((v) => ({ ...v, movedToId: 'N' })) };
    expect(swapped([['N', 'Костюм «Борис»', 'Костюмы', ['1', '2']]], [waiting, { ...card('N', ['1', '2'], { status: 'pending', root: 'Костюмы' }), title: 'Костюм «Борис»' }])).toEqual([]);
  });

  it('с чем сравнить цену: вещь на витрине, в какой бы карточке она ни была; у черновика цены нет, чужую не берём', () => {
    const at = new Date('2026-12-30T00:00:00Z');
    const priced = (p: CatalogProduct, price: number, o: { refused?: number; stockAt?: Date } = {}) => ({ ...p, variants: p.variants.map((v) => ({ ...v, price, stock: 1, refusedStock: o.refused ?? null, stockAt: o.stockAt ?? null })) });
    const ask = (feed: boolean, catalog: ReturnType<typeof priced>[], model: string, sku: string, category = 'Халаты') => knownBy(feed, catalog, (id) => id, at)(model, sku, category);
    // Заведена вручную; артикул модели сменился
    expect(ask(false, [priced(card(null, ['DOC-48'], { hand: true }), 500)], 'G', 'DOC-48')?.price).toBe(500);
    expect(ask(true, [priced(card('OLD', ['A']), 500)], 'NEW', 'A')?.price).toBe(500);
    // Такой же «M» у другого товара; тот же SKU в другом разделе
    expect(ask(false, [priced(card(null, ['M'], { hand: true }), 500)], 'G', 'M')).toBeUndefined();
    expect(ask(false, [priced(card(null, ['DOC-48'], { hand: true }), 500)], 'G', 'DOC-48', 'Обувь')).toBeUndefined();
    // Черновик новой модели и вещь, которая пока продаётся в прежней: цена и отказ — оттуда
    const old = card('OLD', ['A']);
    old.variants[0].movedToId = 'NEW';
    const both = [priced(card('NEW', ['A'], { status: 'pending' }), 9), priced(old, 500, { refused: 3, stockAt: new Date('2026-12-31T00:00:00Z') })];
    expect(ask(false, both, 'NEW', 'A')).toEqual({ price: 500, refused: 3, stock: 1, newer: true });
    expect(ask(true, [both[0]], 'NEW', 'A')).toMatchObject({ price: null, refused: null, newer: false });
  });

  it('тот же файл ещё раз ничего не меняет', () => {
    const all = [card('A', ['1', '2']), card('B', ['3']), card(null, ['1'], { hand: true })];
    expect(run(true, [['A', ['1', '2']], ['B', ['3']]], all)).toEqual(nothing);
  });
});
