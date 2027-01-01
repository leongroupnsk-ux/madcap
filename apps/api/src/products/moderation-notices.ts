import { plural } from '@aesculap/shared';
import type { NotifyPayload } from '../notifications/notifications.service';
import { notShown, type Card } from './moderation-rules';

/*
 * Уведомления об итогах модерации: cards — товары одного поставщика, решённые вместе. О пачке сообщаем одним уведомлением:
 * триста писем закрыли бы в почте и в колокольчике новые заказы.
 */

/** Сколько названий помещается в сводку; остальные поставщик увидит в списке товаров */
const MAX_TITLES = 10;

const goods = (n: number) => `${n} ${plural(n, 'товар', 'товара', 'товаров')}`;
const titles = (cards: Card[]) => [...cards.slice(0, MAX_TITLES).map((c) => `«${c.title}»`), ...(cards.length > MAX_TITLES ? [`и ещё ${cards.length - MAX_TITLES}`] : [])].join(', ');
const stocked = (c: Card) => c.variants.some((v) => v.available > 0);
const link = (cards: Card[], status?: string) => (cards.length === 1 ? `/supplier/products/${cards[0]!.id}` : `/supplier/products${status ? `?status=${status}` : ''}`);

export function approvedNotice(cards: Card[]): NotifyPayload {
  const { title, supplier } = cards[0]!;
  const empty = cards.filter((c) => !stocked(c)).length;
  if (cards.length === 1) {
    const not = notShown('Он', { supplier, stocked: !empty });
    return { title: `Товар «${title}» опубликован`, body: not ? `Товар прошёл модерацию. ${not}` : 'Товар прошёл модерацию и появился на витрине.', link: link(cards) };
  }
  const not = notShown('Они', { supplier, stocked: empty < cards.length });
  const rest = empty ? ` Без остатка: ${empty} — их покупатели увидят, когда остаток пополнится.` : '';
  return { title: `Опубликовано товаров: ${cards.length}`, body: not ? `Товары прошли модерацию. ${not}` : `Товары прошли модерацию и появились на витрине.${rest}`, link: link(cards, 'published') };
}

export function rejectedNotice(cards: Card[], reason: string): NotifyPayload {
  if (cards.length === 1) return { title: `Товар «${cards[0]!.title}» не прошёл модерацию`, body: `Причина: ${reason}\nИсправьте карточку и отправьте снова.`, link: link(cards) };
  return { title: `Не прошли модерацию: ${goods(cards.length)}`, body: `Причина: ${reason}\n${titles(cards)}\nИсправьте карточки и отправьте снова.`, link: link(cards, 'rejected') };
}

export function revisionsApprovedNotice(cards: Card[]): NotifyPayload {
  const { title, supplier, moderationStatus } = cards[0]!;
  if (cards.length > 1) return { title: `Правки опубликованы: ${goods(cards.length)}`, body: `Изменения прошли модерацию.\n${titles(cards)}`, link: link(cards) };
  const not = notShown('Товар', { supplier, stocked: stocked(cards[0]!), hidden: moderationStatus === 'hidden' });
  return { title: `Правки товара «${title}» опубликованы`, body: not ? `Изменения прошли модерацию. ${not}` : 'Изменения прошли модерацию и видны на витрине.', link: link(cards) };
}

export function revisionsRejectedNotice(cards: Card[], reason: string): NotifyPayload {
  if (cards.length === 1) return { title: `Правки товара «${cards[0]!.title}» отклонены`, body: `Причина: ${reason}\nВ карточке осталась прежняя версия.`, link: link(cards) };
  return { title: `Правки отклонены: ${goods(cards.length)}`, body: `Причина: ${reason}\n${titles(cards)}\nВ карточках осталась прежняя версия.`, link: link(cards) };
}

/** open — сколько отправлений с этими товарами поставщик ещё не передал в доставку */
export function takenDownNotice(cards: Card[], reason: string, open: number): NotifyPayload {
  const ship = open ? `\nОткрытые заказы не отменяются (отправлений: ${open}) — отгрузите их как обычно.` : '';
  if (cards.length === 1) return { title: `Товар «${cards[0]!.title}» снят с витрины`, body: `Причина: ${reason}\nИсправьте карточку и отправьте на модерацию.${ship}`, link: link(cards) };
  return { title: `Снято с витрины: ${goods(cards.length)}`, body: `Причина: ${reason}\n${titles(cards)}\nИсправьте карточки и отправьте на модерацию.${ship}`, link: link(cards, 'rejected') };
}
