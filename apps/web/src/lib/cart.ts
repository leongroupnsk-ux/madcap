'use client';

/**
 * Корзина (ТЗ §6.1). В браузере — у всех; у вошедшего дополнительно хранится на сервере
 * (синхронизация в CartSync), чтобы не терялась между устройствами и после входа.
 * price — цена на момент добавления: по ней подсвечиваем изменившиеся позиции.
 */
export type CartLine = { variantId: string; qty: number; fromCapsule?: boolean; price?: number };
const KEY = 'cart-v1';
/** Метка правки, которую сервер ещё не принял: по ней видно, чья корзина свежее — браузера или аккаунта */
const UNSENT = 'cart-unsent';
/** Корзина, какой её последний раз видел сервер: по разнице с ней понятно, что именно поправили в этом браузере */
const BASE = 'cart-base';
const OWNER = 'cart-owner';
const EVENT = 'cart-change';

/** Как в API (cartLineSchema): корзину, где строка больше, сервер не принимает целиком */
export const MAX_LINE_QTY = 99;

const read = (key: string): CartLine[] => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(v) ? v.filter((l) => typeof l?.variantId === 'string' && l.qty > 0).map((l) => ({ ...l, qty: Math.min(l.qty, MAX_LINE_QTY) })) : [];
  } catch {
    return [];
  }
};
export const readCart = () => read(KEY);
export const cartBase = () => read(BASE);

/** quiet — это не правка покупателя: корзина пришла с сервера или обновились цены */
export function writeCart(lines: CartLine[], { quiet = false } = {}) {
  try {
    localStorage.setItem(KEY, JSON.stringify(lines));
    if (!quiet) localStorage.setItem(UNSENT, `${Date.now()}-${Math.random()}`);
  } catch {
    /* приватный режим */
  }
  window.dispatchEvent(new Event(EVENT));
}

export function unsentCart(): string | null {
  try {
    return localStorage.getItem(UNSENT);
  } catch {
    return null;
  }
}

export const cartOwner = () => localStorage.getItem(OWNER);
/** Корзина сервера получена: это новая точка отсчёта для правок. sent — они уже в ней */
export function cartSynced(userId: string, server: CartLine[], sent: boolean) {
  localStorage.setItem(OWNER, userId);
  localStorage.setItem(BASE, JSON.stringify(server));
  if (sent) localStorage.removeItem(UNSENT);
}
/** Корзина опустела вместе с серверной (заказ оформлен) или больше не принадлежит этому браузеру (выход): отправлять нечего */
export function resetCart({ leave = false } = {}) {
  localStorage.removeItem(UNSENT);
  localStorage.removeItem(BASE);
  if (leave) localStorage.removeItem(OWNER);
  writeCart([], { quiet: true });
}

export function addToCart(variantId: string, qty: number, price?: number) {
  const lines = readCart();
  const line = lines.find((l) => l.variantId === variantId);
  // Вещь из капсулы, которую кладут ещё и отдельно, — уже своя: замена капсулы в корзине её не уберёт
  if (line) Object.assign(line, { qty: line.qty + qty, fromCapsule: false });
  else lines.push({ variantId, qty, price });
  writeCart(lines);
}

/**
 * Вся капсула одной группой (ТЗ §5.3): вещи помечаются «Персональная капсула». Капсула в корзине одна: новая заменяет прежнюю,
 * а то, что покупатель положил сам, остаётся.
 */
export function addCapsule(items: { variantId: string; price?: number }[]) {
  const lines = readCart();
  const own = lines.filter((l) => !l.fromCapsule);
  const before = new Map(lines.map((l) => [l.variantId, l]));
  const added = items.filter((i) => !own.some((l) => l.variantId === i.variantId));
  writeCart([...own, ...added.map(({ variantId, price }) => before.get(variantId) ?? { variantId, qty: 1, fromCapsule: true, price })]);
}

/** Капсула в корзине: те же вещи, что сейчас на экране (хотя бы и положенные по одной), другие или её нет */
export function capsuleInCart(variantIds: string[]): 'none' | 'same' | 'other' {
  const lines = readCart();
  const inCart = lines.filter((l) => l.fromCapsule);
  if (variantIds.every((id) => lines.some((l) => l.variantId === id)) && inCart.every((l) => variantIds.includes(l.variantId))) return 'same';
  return inCart.length ? 'other' : 'none';
}

export function setQty(variantId: string, qty: number) {
  writeCart(readCart().map((l) => (l.variantId === variantId ? { ...l, qty } : l)).filter((l) => l.qty > 0));
}

/** Запомнить актуальные цены после проверки — подсветка «цена изменилась» показывается один раз. */
export function rememberPrices(prices: Map<string, number>) {
  const lines = readCart();
  if (lines.every((l) => l.price === prices.get(l.variantId) || !prices.has(l.variantId))) return;
  writeCart(lines.map((l) => (prices.has(l.variantId) ? { ...l, price: prices.get(l.variantId) } : l)), { quiet: true });
}

/** Объединение корзин гостя и аккаунта при входе: берётся большее количество. */
export function mergeLines(a: CartLine[], b: CartLine[]): CartLine[] {
  const out = new Map<string, CartLine>();
  for (const l of [...a, ...b]) {
    const prev = out.get(l.variantId);
    out.set(l.variantId, prev ? { ...prev, qty: Math.max(prev.qty, l.qty), fromCapsule: Boolean(prev.fromCapsule && l.fromCapsule), price: prev.price ?? l.price } : { ...l });
  }
  return [...out.values()];
}

/**
 * Правки этого браузера (от base до local) поверх корзины с сервера: положенное тем временем на телефоне остаётся, убранное и
 * заказанное там не возвращается. Правка строки — это её новое количество, а не прибавка: отправленная дважды, она не удвоится.
 */
export function rebaseCart(base: CartLine[], local: CartLine[], server: CartLine[]): CartLine[] {
  const byId = (list: CartLine[]) => new Map(list.map((l) => [l.variantId, l]));
  const [was, now] = [byId(base), byId(local)];
  // Капсула в корзине одна: положили новую — прежняя уходит, откуда бы её ни добавили. Правка — вся новая капсула, вместе с
  // вещами, общими с прежней: на другом устройстве их могли уже заказать
  const capsule = local.some((l) => l.fromCapsule && !was.get(l.variantId)?.fromCapsule);
  const edits = local.filter((l) => was.get(l.variantId)?.qty !== l.qty || Boolean(was.get(l.variantId)?.fromCapsule) !== Boolean(l.fromCapsule) || (capsule && l.fromCapsule));
  const out = byId(server.filter((l) => (now.has(l.variantId) || !was.has(l.variantId)) && !(capsule && l.fromCapsule && !now.has(l.variantId))));
  for (const l of edits) out.set(l.variantId, l);
  return [...out.values()];
}

export function onCartChange(cb: () => void) {
  window.addEventListener(EVENT, cb);
  window.addEventListener('storage', cb);
  return () => {
    window.removeEventListener(EVENT, cb);
    window.removeEventListener('storage', cb);
  };
}
