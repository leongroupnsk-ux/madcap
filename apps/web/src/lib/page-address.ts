import { CATALOG_PARAMS } from './catalog-params';

/** Что в адресе полезно аналитике: запрос и фильтры каталога, метки рекламы. Остальное (ссылки из писем, адрес возврата после входа) остаётся у нас */
const KEPT = new Set([...CATALOG_PARAMS, 'yclid', 'ysclid', 'ymclid', 'yzclid', 'yqrid', 'gclid', '_openstat']);
const kept = (name: string) => KEPT.has(name) || name.startsWith('utm_');

/** Разделы, где в самом пути номер заказа или запись сотрудника. «/suppliers» — витрина, она сюда не входит */
const PRIVATE = /^\/(?:admin|supplier|pay|orders|account\/orders)(?=\/|$)/;

/** Адрес страницы для Метрики: без лишних параметров, якоря и номера заказа. Непонятный адрес — пустая строка */
export function pageAddress(href: string): string {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return '';
  }
  const section = PRIVATE.exec(u.pathname)?.[0];
  if (section) u.pathname = section;
  // Поиск сотрудника — не поиск по каталогу: в нём почта и телефоны покупателей
  u.search = section ? '' : new URLSearchParams([...u.searchParams].filter(([name]) => kept(name))).toString();
  u.hash = '';
  return u.href;
}

/**
 * Работает ли на странице счётчик. Карту кликов и внешние ссылки tag.js собирает сам и адрес берёт из строки браузера целиком,
 * поэтому там, где в адресе номер заказа или место, куда сотрудник вернётся после входа, счётчика нет совсем.
 */
export const counted = (pathname: string, next: string | null) => ![pathname, next ?? ''].some((p) => PRIVATE.test(p));
