// Форматирование без zod: эти функции нужны клиентским компонентам на каждой странице (шапка, карточки),
// и отдельный модуль не тянет в браузер схемы и zod (вместе с "sideEffects": false в package.json; docs/PERF.md).

export const toKopecks = (rub: number) => Math.round(rub * 100);
export const toRubles = (kop: number) => kop / 100;
export const formatRub = (kop: number) => `${(kop / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`;

/** Проценты из базисных пунктов: 1250 → «12,5%» */
export const percentRu = (bp: number) => `${(bp / 100).toLocaleString('ru-RU')}%`;
/** В акции поставщик платит меньшую из двух комиссий — свою или акционную: участие не должно обходиться ему дороже обычных продаж */
export const promoCommission = (own: number, promo: number) => Math.min(own, promo);
/**
 * Комиссия продажи для показа — «9,2%, акция»: own — комиссия поставщика на день заказа, в отправлении с акционными вещами удержано меньше.
 * Разница в несколько копеек — округление по каждой вещи, а не акция.
 */
export const commissionRu = (commission: number, goods: number, own: number) => {
  const less = (Math.abs(goods) * own) / 10000 - Math.abs(commission);
  return Math.abs(less) <= 5 ? percentRu(own) : `${percentRu(Math.round(Math.abs(commission / goods) * 10000))}${less > 0 ? ', акция' : ''}`;
};

/** Склонение по числу: plural(4, 'вещь', 'вещи', 'вещей') → «вещи». */
export const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
};

/**
 * Даты магазина — московские, где бы ни были сервер (он живёт по UTC) и покупатель: иначе страница, собранная сервером,
 * и та же страница в браузере показывают разные числа, а письмо расходится с сайтом.
 */
export const dateRu = (d: string | Date, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'long' }) =>
  new Date(d).toLocaleDateString('ru-RU', { ...opts, timeZone: 'Europe/Moscow' });
/** «12:04» по Москве */
export const timeRu = (d: string | Date) => new Date(d).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });

/** Дата и время вместе; вид — как у toLocaleString: { dateStyle: 'short', timeStyle: 'short' } */
export const dateTimeRu = (d: string | Date, opts: Intl.DateTimeFormatOptions = { dateStyle: 'short', timeStyle: 'short' }) =>
  new Date(d).toLocaleString('ru-RU', { ...opts, timeZone: 'Europe/Moscow' });

/** Москва — UTC+3 круглый год */
const MSK_MS = 3 * 3_600_000;
/** Год, месяц (с нуля) и порядковый номер московских суток — чтобы сравнивать даты */
export const mskParts = (d: string | Date) => {
  const at = new Date(new Date(d).getTime() + MSK_MS);
  return { year: at.getUTCFullYear(), month: at.getUTCMonth(), date: at.getUTCDate(), day: Math.floor(at.getTime() / 86_400_000) };
};
/** Начало месяца по Москве; month — с нуля, 12 — январь следующего года */
export const mskMonthStart = (year: number, month: number) => new Date(Date.UTC(year, month, 1) - MSK_MS);
/** «2026-12-31T23:59» по Москве — значение поля datetime-local; первые 10 знаков — для поля date */
export const mskInput = (d: string | Date) => new Date(new Date(d).getTime() + MSK_MS).toISOString().slice(0, 16);
/** Обратно: московское время из поля datetime-local */
export const fromMskInput = (v: string) => new Date(`${v}:00+03:00`);

/**
 * Не длиннее max знаков. Эмодзи занимает два места в строке, и slice может разрезать его пополам. Такую половину не принимает
 * ни PostgreSQL, ни encodeURIComponent: запрос заканчивался бы ответом 500.
 */
export const cut = (s: string, max: number) => s.slice(0, max).replace(/\p{Surrogate}$/u, '');
