/**
 * Параметры, которые понимает каталог. Рекламные метки остаются в адресе первой открытой страницы — их читает Метрика, — а в
 * запросы к API и в ссылки внутри каталога не идут: иначе у каждого рекламного перехода были бы свои адреса страниц и свой кэш.
 */
export const CATALOG_PARAMS = ['category', 'q', 'gender', 'size', 'color', 'brand', 'specialty', 'height', 'priceFrom', 'priceTo', 'sale', 'fit', 'sort', 'page', 'perPage'];

/** То же для адреса, открытого в браузере */
export function catalogParams(all: { getAll(name: string): string[] }) {
  const q = new URLSearchParams();
  for (const k of CATALOG_PARAMS) all.getAll(k).forEach((v) => q.append(k, v));
  return q;
}
