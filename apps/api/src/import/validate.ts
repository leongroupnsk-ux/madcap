import { sizeKind, ONE_SIZE, clothesChart, defaultPack, isSizeList, normalizeHeight, normalizeSize, type Pack } from '@aesculap/shared';
import type { Gender } from '@prisma/client';
import { Matcher, genderOf, lower, main, mappingKey, sizeMappingKey, sizeOf, type Category, type Mapping, type Named, type SizeOf } from './match';
import { COLUMNS, PATH, type RawRow } from './parse';
import type { Known, Relink } from './relink';

/** Ссылок на фото у одной модели: в карточку попадают первые, остальные только удлиняли бы проверку */
export const MAX_PHOTO_LINKS = 20;
const MAX_UNKNOWN = 300;
const MAX_SUMMARY = 60;

/** error — строка не загружена, warning — загружена, но поставщику стоит посмотреть */
export type Issue = { row: number; field: string; message: string; level: 'error' | 'warning' };
export type Unknown = { kind: Mapping['kind']; of?: SizeOf; key: string; label: string; count: number; example: string };
export type SummaryLine = { level: Issue['level']; field: string; message: string; count: number; rows: number[] };
/** Строка отчёта: номер, артикул модели, SKU, название, итог */
export type ReportRow = [row: number, externalId: string, sku: string, title: string, state: 'ok' | 'warning' | 'error' | 'skipped'];

export type VariantRow = {
  sku: string; size: string; heightRange: string | null; supplierSize: string | null; colorId: string; price: number; oldPrice: number | null; stock: number;
  /** Чего в файле нет, у существующей вещи не меняем; у новой — обычное для категории */
  pack: Partial<Pack>; packDefault: Pack;
};
export type ProductGroup = {
  externalId: string; title: string; brand: string; categoryId: string; gender: Gender; fabric: string; treatment: string;
  washing: string; description: string; specialtyIds: string[]; photos: string[]; variants: VariantRow[];
};
export type Payload = {
  groups: ProductGroup[];
  /** Остатки вещей, чьи строки не прошли проверку: сами вещи уже есть, и продавать их сверх остатка нельзя */
  stocks: { sku: string; externalId: string; stock: number }[];
  /** SKU всех строк, и с ошибками тоже: только отсутствие в фиде значит «нет в наличии» */
  present: string[];
  /** Артикулы моделей всех строк, и с ошибками тоже */
  models: string[];
};
export type Dictionaries = {
  categories: Category[]; colors: Named[]; specialties: Named[]; mappings: Mapping[]; brands: { name: string; sizeChart: unknown }[];
  supplierName: string;
  /** Что об этой вещи уже известно (relink.ts) */
  known?: (externalId: string, sku: string, categoryId?: string) => Known | undefined;
};

/** Длиннее значений в прайсах не бывает, а мегабайт в одной ячейке занял бы сервер на минуты */
const MAX_CELL: Partial<Record<keyof RawRow, number>> = { title: 300, category: 500, specialties: 1000, description: 20_000, photos: 20_000 };
const clip = (r: RawRow): RawRow => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, MAX_CELL[k as keyof RawRow] ?? 200) : v])) as RawRow;
/** Цена изменилась больше чем во столько раз — скорее ошибка в файле, чем распродажа: такая правка идёт в продажу без модерации */
const PRICE_JUMP = 10;

const LABEL = new Map<string, string>(COLUMNS.map((c) => [c.key, c.label.replace(' (ссылки через |)', '')]));
export const fieldLabel = (key: string) => LABEL.get(key) ?? key;

/** «4 590,00 руб.», «1,234.50», «12 шт» → число; NaN — числа нет */
export function toNumber(raw: string | undefined): number {
  const m = /-?\d[\d\s.,]*/.exec((raw ?? '').replace(/[\u00a0\u202f]/g, ' '));
  if (!m) return NaN;
  let s = m[0].replace(/\s/g, '').replace(/[.,]+$/, '');
  if (s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  return Number(s.replace(',', '.'));
}

/** Цена: в прайсе «4,590 ₽» и «4.590 руб.» — это тысячи. Трёх знаков у копеек не бывает */
export function toPrice(raw: string | undefined): number {
  const s = (/\d[\d\s.,]*/.exec((raw ?? '').replace(/[\u00a0\u202f]/g, ' '))?.[0] ?? '').replace(/\s/g, '').replace(/[.,]+$/, '');
  return /^[1-9]\d{0,2}(?:,\d{3})+$|^[1-9]\d{0,2}(?:\.\d{3})+$/.test(s) ? Number(s.replace(/[.,]/g, '')) : toNumber(raw);
}

const NOT_IN_STOCK = /^(?:не(?:т|\s)|недоста|недоступ|отсутств|распродан|продан|закончил|снят|под заказ|на заказ|предзаказ|ожида|not |out of|no$|none|false|-+$)/;
/** Остаток: число или слово. Сколько именно — неизвестно («есть», «<10»): ставим меньшее, что точно есть */
export function toStock(raw: string | undefined): { value: number; note?: string } | null {
  const s = lower(raw);
  if (!s) return null;
  if (NOT_IN_STOCK.test(s)) return { value: 0 };
  const n = toNumber(s);
  if (Number.isFinite(n)) {
    // 1С и МойСклад показывают минус, когда продано больше, чем оприходовано: вещи точно нет
    if (n < 0) return { value: 0, note: `остаток «${raw!.trim()}» меньше нуля: считаем, что вещи нет` };
    if (!Number.isInteger(n)) return null;
    if (/<|менее|меньше|^до\s/.test(s)) return { value: Math.min(n, 1), note: `точный остаток не указан («${raw!.trim()}»), поставили ${Math.min(n, 1)}` };
    return { value: Math.min(n, 100_000), ...(/>|более|больше|свыше|\+$/.test(s) ? { note: `точный остаток не указан («${raw!.trim()}»), поставили ${n}` } : {}) };
  }
  return /есть|в наличии|много|достаточно|мало|да$|yes|true|in stock|\+/.test(s) ? { value: 1, note: 'точный остаток не указан: вещь есть в наличии, поставили 1' } : null;
}

/** «Костюм «Лайт» (синий, 48/170-176)» — 1С пишет характеристику вещи в скобках или через запятую в конце */
function tail(title: string): { parts: string[]; clean: string } {
  const m = /^(.*?)[\s,]*\(([^()]+)\)\s*$/.exec(title);
  if (m) return { parts: m[2].split(/[,;]/).map((s) => s.trim()).filter(Boolean), clean: m[1].trim() };
  const [head, ...rest] = title.split(/,\s*/);
  return { parts: rest.map((s) => s.trim()).filter(Boolean), clean: head.trim() };
}

/** «ООО «МедТекс»» → «МедТекс»: бренд, если поставщик его не указал */
export const brandFrom = (legalName: string) => legalName.replace(/^(?:ооо|оао|пао|зао|ао|ип|нко|тоо)\s+/i, '').replace(/[«»"“”]/g, '').trim() || legalName;

const http = (u: string) => (u.startsWith('//') ? `https:${u}` : u);

/** Проверка строк и перевод значений поставщика в справочники. Только расчёт: в базу ничего не пишет */
export function validateRows(rows: RawRow[], d: Dictionaries) {
  const m = new Matcher(d);
  const byId = new Map(d.categories.map((c) => [c.id, c]));
  const specByName = new Map(d.specialties.map((s) => [lower(s.name), s.id]));
  const charts = new Map(d.brands.map((b) => [lower(b.name), clothesChart(b.sizeChart)]));
  const ownBrand = brandFrom(d.supplierName);

  const issues: Issue[] = [];
  const report: ReportRow[] = [];
  const unknown = new Map<string, Unknown>();
  const groups = new Map<string, ProductGroup>();
  const stocks: Payload['stocks'] = [];
  const present: string[] = [];
  const models = new Set<string>();
  const seenSku = new Set<string>();
  let skipped = 0;

  for (const raw of rows) {
    const r = clip(raw);
    const own: Issue[] = [];
    const add = (level: Issue['level'], field: string, message: string) => own.push({ row: r.__row, field, message, level });
    const err = (field: string, message: string) => add('error', field, message);
    const warn = (field: string, message: string) => add('warning', field, message);
    const ask = (kind: Unknown['kind'], raw: string | undefined, of: SizeOf = null) => {
      const key = kind === 'size' ? sizeMappingKey(raw, of) : mappingKey(raw);
      const id = `${kind}:${key}`;
      const u = unknown.get(id);
      if (u) u.count++;
      else unknown.set(id, { kind, ...(of ? { of } : {}), key, label: raw?.trim().slice(0, 200) ?? '', count: 1, example: r.title?.slice(0, 150) ?? '' });
    };
    const done = (state: ReportRow[4]) => {
      issues.push(...own);
      report.push([r.__row, r.external_id ?? '', r.sku ?? '', (r.title ?? '').slice(0, 200), state]);
    };

    const category = m.category(r.category, r.title ?? '');
    if (category && 'skip' in category) {
      skipped++;
      done('skipped');
      continue;
    }
    for (const f of ['external_id', 'title', 'sku'] as const) if (!r[f]?.trim()) err(f, 'пусто');
    const sku = r.sku?.trim() ?? '';
    const key = r.external_id?.trim() ?? '';
    if (key) models.add(key);
    const known = d.known?.(key, sku, category?.id);
    const skuKey = lower(sku);
    const repeated = skuKey !== '' && seenSku.has(skuKey);
    if (repeated) err('sku', `SKU ${sku} повторяется в файле`);
    seenSku.add(skuKey);
    if (sku && !repeated) present.push(sku);

    if (!category) {
      err('category', r.category ? `категории «${r.category}» нет в справочнике` : 'категория не указана');
      ask('category', r.category);
    } else if (category.note) warn('category', category.note);
    const cat = category ? byId.get(category.id) : undefined;

    const t = tail(r.title ?? '');
    let title = r.title?.trim() ?? '';

    let color = m.color(r.color);
    if (!r.color?.trim()) {
      // Соответствие для «не указан» — одно на все такие вещи, поэтому цвет из названия точнее. Но «Оливия» — скорее имя
      // модели, а «с бордовым кантом» — подробность: с ответом поставщика они не спорят
      const named = (of: (x: string) => string) => t.parts.map((p) => m.colorIn(of(p))).find(Boolean) ?? m.colorIn(of(title));
      const bare = (x: string) => x.replace(/«[^»]*»|"[^"]*"|[“„][^“”]*[“”]/g, ' ');
      const own = (x: string) => main(lower(bare(x))).replace(/(?:[а-я-]+\s+)?(?:отделк|кант(?![а-я]*он)|вставк|кнопк|пуговиц|строчк)[^,;:.!]*/g, ' ');
      const fromTitle = color ? named(own) : (named(bare) ?? named((x) => x));
      if (fromTitle) {
        color = { id: fromTitle.id, note: `цвет не указан, взяли из названия: ${fromTitle.name}` };
        if (t.parts.some((p) => m.colorIn(p))) title = t.clean;
      }
    }
    const colorId = color && 'id' in color ? color.id : null;
    if (!colorId) {
      err('color', r.color?.trim() ? `цвета «${r.color}» нет в справочнике` : 'цвет не указан');
      ask('color', r.color);
    } else if (color && 'note' in color && color.note) warn('color', color.note);

    const brand = r.brand?.trim().slice(0, 60) || ownBrand;
    if (!r.brand?.trim()) warn('brand', `бренд не указан, поставили «${ownBrand}»`);

    const opts = { ...sizeKind(cat?.slot, `${r.category ?? ''} ${r.title ?? ''}`), chart: charts.get(lower(brand)) ?? null };
    let rawSize = r.size?.trim() ?? '';
    let rawHeight = r.height_range?.trim() ?? '';
    if (!rawSize && t.parts.length) {
      // Размер в названии: «(синий, 48/170-176)». Просто число в хвосте размером не считаем, если оно не в шкале
      const part = t.parts.find((p) => normalizeSize(p, opts));
      if (part) {
        rawSize = part;
        rawHeight ||= t.parts.find((p) => p !== part && /рост|\d{3}/i.test(p) && normalizeHeight(p)) ?? '';
        title = t.clean;
        warn('size', 'размер не указан, взяли из названия');
      }
    }
    // У шапочки или бейджа размера может и не быть
    if (!rawSize && cat?.slot === 'accessory') rawSize = ONE_SIZE;
    let size = m.size(rawSize, rawHeight, opts);
    // Размеры аксессуаров — обхват головы, длина: в справочник одежды они не входят и подбору не нужны
    if ('error' in size && size.error === 'size' && cat?.slot === 'accessory') size = { size: rawSize.slice(0, 16), heightRange: null, supplierSize: null };
    if ('error' in size) {
      if (size.error === 'size') {
        err('size', !rawSize ? 'размер не указан' : isSizeList(rawSize) ? `в строке сразу несколько размеров («${rawSize}»): нужна своя строка на каждый` : `размера «${rawSize}» нет в справочнике`);
        // Нет категории — неизвестно, одежда это или обувь: сначала поставщик выберет её
        if (cat) ask('size', rawSize, sizeOf(opts));
      } else {
        err('height_range', `рост «${rawHeight}» не понят`);
        ask('height', rawHeight);
      }
    }

    const gender = genderOf(r.gender, `${(r.category ?? '').split(PATH).join(' ')} ${r.title ?? ''}`);
    if (!gender) warn('gender', `пол «${r.gender}» не понят, поставили «Унисекс»`);
    const specNames = (r.specialties ?? '').split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    const specialtyIds = [...new Set(specNames.map((n) => specByName.get(lower(n))).filter((x): x is string => !!x))];
    for (const n of new Set(specNames)) if (!specByName.has(lower(n))) warn('specialties', `специальности «${n}» нет в справочнике, пропустили`);

    const price = toPrice(r.price);
    const was = known?.price;
    if (!(price > 0)) err('price', r.price ? `цена «${r.price}» — нужно число больше нуля` : 'цена не указана');
    else if (price > 1_000_000) err('price', `цена «${r.price}» больше миллиона`);
    else if (was && (price * 100 * PRICE_JUMP < was || price * 100 > was * PRICE_JUMP)) err('price', `цена «${r.price}» отличается от нынешней (${(was / 100).toLocaleString('ru-RU')} ₽) больше чем в ${PRICE_JUMP} раз. Если она верна, измените её в карточке товара`);
    let oldPrice: number | null = r.old_price ? toPrice(r.old_price) : null;
    if (oldPrice !== null && !(oldPrice > price)) {
      if (oldPrice > 0 && oldPrice < price) warn('old_price', 'старая цена ниже текущей, скидку не показываем');
      oldPrice = null;
    }
    const stock = toStock(r.stock);
    if (!stock) err('stock', r.stock?.trim() ? `остаток «${r.stock}» — нужно целое число от нуля` : 'остаток не указан');
    else if (stock.note) warn('stock', stock.note);

    const refused = known?.refused ?? null;
    if (stock && refused !== null && stock.value > 0 && (stock.value <= refused || known?.newer)) warn('stock', 'вы отказали по этой вещи «нет в наличии», а остаток прежний: оставили 0. Если она появилась, впишите остаток в карточке товара');
    else if (stock && known?.newer && known.stock !== stock.value) warn('stock', 'остаток на сайте сообщили позже, чем сделана эта выгрузка (в карточке, по API или отказом): оставили прежний');

    const pack: Partial<Pack> = {};
    const weight = toNumber(r.weight_g);
    // «0,6» в колонке граммов — это килограммы
    if (weight > 0) pack.weightG = Math.round(weight < 10 ? weight * 1000 : weight);
    for (const [k, f] of [['lengthMm', 'length_mm'], ['widthMm', 'width_mm'], ['heightMm', 'height_mm']] as const) {
      const v = Math.round(toNumber(r[f]));
      if (v > 0) pack[k] = v;
    }
    const packDefault = cat ? defaultPack(cat, cat.parentId ? byId.get(cat.parentId) : null) : defaultPack({ slot: null });
    if ((pack.weightG ?? 0) > 30_000) delete pack.weightG;
    for (const k of ['lengthMm', 'widthMm', 'heightMm'] as const) if ((pack[k] ?? 0) > 1500) delete pack[k];
    const absent = [pack.weightG ? '' : 'вес', pack.lengthMm && pack.widthMm && pack.heightMm ? '' : 'габариты'].filter(Boolean).join(' и ');
    if (absent) warn(pack.weightG ? 'length_mm' : 'weight_g', `${absent} — не указано, берём обычное для категории`);

    const links = [...new Set((r.photos ?? '').split(/[|\s]+|[,;](?=\s*(?:https?:)?\/\/)/).filter(Boolean).map(http))];
    const photos = links.filter((u) => /^https?:\/\//i.test(u) && u.length <= 1000).slice(0, MAX_PHOTO_LINKS);
    if (photos.length < Math.min(links.length, MAX_PHOTO_LINKS)) warn('photos', 'есть ссылки на фото, которые не начинаются с http(s):// или слишком длинные, — пропустили');

    if (own.some((i) => i.level === 'error')) {
      if (sku && !repeated && stock && key) stocks.push({ sku, externalId: key, stock: stock.value });
      // Замечания к незагруженной строке только отвлекают от ошибки
      own.splice(0, own.length, ...own.filter((i) => i.level === 'error'));
      done('error');
      continue;
    }
    let g = groups.get(key);
    if (!g) {
      g = {
        externalId: key, title: title.slice(0, 150), brand, categoryId: cat!.id, gender: gender ?? 'unisex', fabric: (r.fabric ?? '').slice(0, 200),
        treatment: (r.treatment ?? '').slice(0, 200), washing: (r.washing ?? '').slice(0, 200), description: r.description ?? '',
        specialtyIds, photos: [], variants: [],
      };
      groups.set(key, g);
    }
    for (const u of photos) if (g.photos.length < MAX_PHOTO_LINKS && !g.photos.includes(u)) g.photos.push(u);
    const ok = size as Exclude<typeof size, { error: unknown }>;
    if (g.variants.some((x) => x.colorId === colorId && x.size === ok.size && x.heightRange === ok.heightRange)) warn('size', 'цвет, размер и рост такие же, как у другой вещи этой модели: покупатель увидит одну');
    g.variants.push({ sku, ...ok, colorId: colorId!, price, oldPrice, stock: stock!.value, pack, packDefault });
    done(own.length ? 'warning' : 'ok');
  }

  return {
    payload: { groups: [...groups.values()], stocks, present, models: [...models] } satisfies Payload,
    issues,
    report,
    summary: summarize(issues),
    unknown: [...unknown.values()].sort((a, b) => b.count - a.count).slice(0, MAX_UNKNOWN),
    skipped,
    errorRows: report.filter((x) => x[4] === 'error').length,
    warningRows: report.filter((x) => x[4] === 'warning').length,
  };
}

/** Что импорт сделает с вещами, которые уже есть под другими артикулами: поставщик узнаёт об этом до записи */
export function explain(v: ReturnType<typeof validateRows>, link: Relink) {
  const rows = new Map(v.report.map((r) => [`${r[1].trim()}\n${r[2].trim()}`, r]));
  const note = (externalId: string, sku: string, field: string, message: string) => {
    const r = rows.get(`${externalId}\n${sku}`);
    if (!r) return;
    v.issues.push({ row: r[0], field, message, level: 'warning' });
    if (r[4] === 'ok') r[4] = 'warning';
  };
  for (const { product, externalId } of link.renamed) {
    const sku = v.payload.groups.find((g) => g.externalId === externalId)!.variants[0].sku;
    note(externalId, sku, 'external_id', product.externalId ? `артикул модели был «${product.externalId}», стал «${externalId}»: карточка «${product.title}» прежняя` : `это ваша карточка «${product.title}»: обновляем в ней цены и остатки`);
    if (product.status === 'hidden') note(externalId, sku, 'external_id', `карточка «${product.title}» снята с витрины, её вещи не продаются. Чтобы продавать, верните её на витрину в разделе «Товары»`);
  }
  for (const m of link.moved) note(m.externalId, m.sku, 'external_id', m.now ? `вещь перенесли из товара «${m.from.title}» вместе с её заказами${m.from.status === 'published' && m.to?.status === 'hidden' && m.to.variants.length ? `. Карточка «${m.to.title}» снята с витрины, поэтому вещь больше не продаётся` : ''}` : `вещь переходит из товара «${m.from.title}»: пока новая карточка не опубликована, продаётся там`);
  for (const t of link.twins) note(t.externalId, t.sku, 'sku', `такой же SKU у вашего товара «${t.other.title}». Если это одна и та же вещь, оставьте её в одном товаре, иначе остаток продастся дважды`);
  v.summary = summarize(v.issues);
  v.warningRows = v.report.filter((x) => x[4] === 'warning').length;
}

/** Одинаковые ошибки — одной строкой с числом: 300 строк с тем же цветом исправляются один раз */
export function summarize(issues: Issue[]): SummaryLine[] {
  const out = new Map<string, SummaryLine>();
  for (const i of issues) {
    const key = `${i.level}:${i.field}:${i.message}`;
    const line = out.get(key) ?? { level: i.level, field: i.field, message: i.message, count: 0, rows: [] };
    line.count++;
    if (line.rows.length < 5) line.rows.push(i.row);
    out.set(key, line);
  }
  const sorted = [...out.values()].sort((a, b) => (a.level === b.level ? b.count - a.count : a.level === 'error' ? -1 : 1));
  return sorted.slice(0, MAX_SUMMARY);
}
