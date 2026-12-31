'use client';

import { useEffect } from 'react';
import { api } from '@/lib/api';
import { cartBase, cartOwner, cartSynced, mergeLines, onCartChange, readCart, rebaseCart, unsentCart, writeCart, type CartLine } from '@/lib/cart';

const print = (lines: CartLine[]) => lines.map((l) => `${l.variantId}:${l.qty}:${Boolean(l.fromCapsule)}`).sort().join();

/**
 * У вошедшего корзина хранится и на сервере (ТЗ §6.1). При входе корзина гостя объединяется с корзиной аккаунта. Дальше
 * объединять нельзя: убранное на телефоне возвращалось бы с компьютера, а две капсулы складывались бы в одну. Поэтому берётся
 * корзина с сервера, а поверх неё — только то, что поправили в этом браузере.
 */
async function sync(userId: string) {
  for (let i = 0; i < 3; i++) {
    const server = (await api<{ lines: CartLine[] }>('/cart')).lines;
    const local = readCart();
    const [owner, mark] = [cartOwner(), unsentCart()];
    // Осталась корзина другого аккаунта (его сессия закончилась): она ему и достанется, а положенное после — текущему
    const was = new Map(cartBase().map((l) => [l.variantId, l.qty]));
    const next = !owner
      ? mergeLines(server, local)
      : !mark
        ? server
        : owner === userId
          ? rebaseCart(cartBase(), local, server)
          : mergeLines(server, local.filter((l) => was.get(l.variantId) !== l.qty));
    const prices = new Map(local.map((l) => [l.variantId, l.price]));
    const priced = next.map((l) => ({ ...l, price: l.price ?? prices.get(l.variantId) }));
    const same = print(next) === print(server);
    cartSynced(userId, server, same);
    if (same && print(local) === print(server)) return;
    // Не дошло до сервера — метка останется, и правку отправит следующая попытка
    writeCart(priced, { quiet: same || Boolean(mark) });
    if (same) return;

    const sentMark = unsentCart();
    const saved = (await api<{ lines: CartLine[] }>('/cart', { lines: next.map(({ variantId, qty, fromCapsule }) => ({ variantId, qty, fromCapsule })) }, 'PUT')).lines;
    const done = unsentCart() === sentMark;
    // Пока отправляли, корзину поправили ещё раз: переносим новую правку на сохранённое и повторяем
    const left = done ? saved : rebaseCart(next, readCart(), saved);
    const known = new Map(readCart().map((l) => [l.variantId, l.price]));
    cartSynced(userId, saved, done);
    writeCart(left.map((l) => ({ ...l, price: l.price ?? known.get(l.variantId) })), { quiet: true });
    if (done) return;
  }
}

export function CartSync({ userId }: { userId: string | null }) {
  useEffect(() => {
    if (!userId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** edited — только отправить правку, если её ещё не отправила другая вкладка */
    const run = (edited: boolean) => {
      const work = async () => {
        if (!edited || unsentCart()) await sync(userId).catch(() => undefined);
      };
      // Вкладки одного браузера делят корзину: сверяют её по очереди
      void (navigator.locks ? navigator.locks.request('cart-sync', work) : work());
    };
    // На каждую правку — одна отправка: сверка сама пишет корзину, и при сбое сервера запросы шли бы без конца
    let seen: string | null = null;
    const off = onCartChange(() => {
      const mark = unsentCart();
      if (!mark || mark === seen) return;
      seen = mark;
      clearTimeout(timer);
      timer = setTimeout(() => run(true), 400);
    });
    // Вкладка пролежала открытой, а корзину тем временем поправили на телефоне
    const back = () => document.visibilityState === 'visible' && run(false);
    document.addEventListener('visibilitychange', back);
    run(false);
    return () => {
      off();
      document.removeEventListener('visibilitychange', back);
      clearTimeout(timer);
    };
  }, [userId]);
  return null;
}
