import { cut } from '@aesculap/shared';

/** Фильтры каталога из адреса страницы. Значения приходят от посетителя, поэтому сначала — cleanQuery. */
export type CatalogQuery = {
  category?: string;
  q?: string;
  gender?: string | string[];
  size?: string | string[];
  color?: string | string[];
  brand?: string | string[];
  specialty?: string | string[];
  height?: string | string[];
  priceFrom?: string;
  priceTo?: string;
  sale?: string;
  /** «Только подходящее вам» (панель фильтров макета): товары, подходящие профилю покупателя */
  fit?: string;
  sort?: string;
  page?: string;
  perPage?: string;
};

const SORTS = ['popular', 'new', 'price_asc', 'price_desc'] as const;
export type Sort = (typeof SORTS)[number];

export type CleanQuery = {
  category?: string;
  q?: string;
  gender: string[];
  size: string[];
  color: string[];
  brand: string[];
  specialty: string[];
  height: string[];
  /** Рубли */
  priceFrom?: number;
  priceTo?: number;
  sale: boolean;
  fit: boolean;
  /** Нет — «Рекомендуемые» */
  sort?: Sort;
  page: number;
  perPage: number;
};

export const PER_PAGE = 30;
const MAX_PER_PAGE = 60;
/** Цена в базе — копейки в int4 */
const MAX_PRICE = 20_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string) => UUID.test(v);

/** Одно значение: при повторе параметра (?q=a&q=b) — первое; вложенные объекты не принимаются */
const one = (v: unknown): string | undefined => {
  const x = Array.isArray(v) ? v[0] : v;
  return typeof x === 'string' && x.trim() ? cut(x.trim(), 200) : undefined;
};
const many = (v: unknown, ok: (x: string) => boolean = () => true): string[] => {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  return [...new Set(raw.filter((x): x is string => typeof x === 'string').map((x) => cut(x.trim(), 100)))].filter((x) => x && ok(x)).slice(0, 50);
};
/** Целое от 1 до max; всё остальное — fallback */
export const int = (v: unknown, fallback: number, max: number): number => {
  const n = Math.trunc(Number(one(v)));
  return n >= 1 ? Math.min(max, n) : fallback;
};
/** До рубля: иначе каждая сотая копейки — своя запись кэша */
const price = (v: unknown): number | undefined => {
  const n = Math.round(Number(one(v)));
  return n > 0 ? Math.min(MAX_PRICE, n) : undefined;
};

/**
 * Известные параметры в допустимых пределах. Раньше значения шли в расчёт как есть: дробный или отрицательный perPage
 * давал миллионы страниц или весь каталог одним ответом, а посторонний параметр (метка рекламы) — отдельную запись кэша.
 */
export function cleanQuery(raw: CatalogQuery): CleanQuery {
  return {
    category: one(raw.category),
    q: one(raw.q),
    gender: many(raw.gender, (g) => ['female', 'male', 'unisex'].includes(g)),
    size: many(raw.size),
    color: many(raw.color, isUuid),
    brand: many(raw.brand),
    specialty: many(raw.specialty, isUuid),
    height: many(raw.height),
    priceFrom: price(raw.priceFrom),
    priceTo: price(raw.priceTo),
    sale: one(raw.sale) === '1',
    fit: one(raw.fit) === '1',
    sort: SORTS.find((s) => s === one(raw.sort)),
    page: int(raw.page, 1, 1_000_000),
    perPage: int(raw.perPage, PER_PAGE, MAX_PER_PAGE),
  };
}
