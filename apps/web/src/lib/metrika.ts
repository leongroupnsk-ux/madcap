'use client';

import { loadScript } from './load-script';
import { pageAddress } from './page-address';

/**
 * Яндекс Метрика. Счётчик подключается только с номером из API (METRIKA_ID) и только после согласия
 * на аналитические cookie (MetrikaCounter). Вебвизор выключен (ПДн), карта кликов, внешние ссылки и точный показатель
 * отказов — включены. Хиты страниц шлём сами (defer: true) — так считаются и переходы внутри SPA, а адрес и источник
 * уходят без личных ссылок и номеров (page-address.ts).
 */
const TAG = 'https://mc.yandex.ru/metrika/tag.js';

/** Цели в Метрике: идентификаторы нужно завести в интерфейсе счётчика как «JavaScript-событие» */
export const GOALS = {
  quizDone: 'quiz_done',
  capsuleToCart: 'capsule_to_cart',
  orderPlaced: 'order_placed',
  premiumRequest: 'premium_request',
} as const;
export type Goal = (typeof GOALS)[keyof typeof GOALS];

/** Ссылка, которую Метрика не отправляет: адреса внешних ссылок она передаёт целиком, а в этой — код для одного человека */
export const PRIVATE_LINK = 'ym-disable-tracklink';

type Ym = ((id: number, method: string, ...args: unknown[]) => void) & { a?: unknown[]; l?: number };
declare global {
  interface Window {
    ym?: Ym;
  }
}

/** Номер работающего счётчика */
let counter: number | null = null;
/** Последний отправленный просмотр — источник следующего, в том числе в другом разделе сайта */
let previous = '';
/** Он же, пока счётчик не остановлен: тот же адрес второй раз — не новый просмотр */
let current = '';

const source = () => previous || pageAddress(document.referrer);

/** Загрузить tag.js и включить счётчик. wanted — нужен ли он ещё: пока скрипт грузился, человек мог уйти в кабинет */
export async function startMetrika(id: number, wanted: () => boolean): Promise<void> {
  // Очередь вызовов до загрузки tag.js — как в официальном коде счётчика
  window.ym ??= Object.assign((...args: unknown[]) => void (window.ym!.a ??= []).push(args), { l: Date.now() }) as Ym;
  try {
    await loadScript(TAG);
  } catch {
    return; // Блокировщик рекламы или сеть — сайт работает без аналитики; следующий вызов попробует снова
  }
  if (counter !== null || !wanted()) return;
  counter = id;
  // Без referrer скрипт взял бы document.referrer как есть
  window.ym(id, 'init', { defer: true, clickmap: true, trackLinks: true, accurateTrackBounce: true, webvisor: false, referrer: source() });
  metrikaHit();
}

/** Выключить: иначе скрипт, загруженный на витрине, продолжал бы собирать клики и адреса в кабинете и админке */
export function stopMetrika() {
  if (counter === null) return;
  window.ym!(counter, 'destruct');
  counter = null;
  current = '';
}

/** Просмотр открытой страницы (первый и каждый переход внутри сайта) */
export function metrikaHit() {
  const url = pageAddress(window.location.href);
  if (counter === null || url === current) return;
  const referer = source();
  window.ym!(counter, 'hit', url, referer ? { referer } : {});
  previous = current = url;
}

/**
 * Достижение цели — только если счётчик работает (без согласия или без ключа — ничего не делает).
 * Промис ждёт отправки (не дольше 400 мс): перед переходом на другую страницу цель не теряется.
 */
export function reachGoal(goal: Goal): Promise<void> {
  if (counter === null) return Promise.resolve();
  const id = counter;
  return new Promise((resolve) => {
    const t = setTimeout(resolve, 400);
    try {
      window.ym!(id, 'reachGoal', goal, undefined, () => {
        clearTimeout(t);
        resolve();
      });
    } catch {
      clearTimeout(t);
      resolve();
    }
  });
}
