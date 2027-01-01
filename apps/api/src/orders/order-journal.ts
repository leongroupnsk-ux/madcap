import { RETURN_METHOD_LABEL, SHIPMENT_STATUS_LABEL, formatRub, plural } from '@aesculap/shared';
import type { Prisma } from '@prisma/client';

type Row = { action: string; data: Prisma.JsonValue; at: Date; actor: { email: string; deletedAt: Date | null } | null };
type Data = {
  reason?: string; note?: string; method?: string; amount?: number; items?: { qty: number }[]; withDelivery?: boolean; outOfStock?: string[]; via?: string;
  before?: Record<string, string> | string; after?: Record<string, string> | string; from?: string; to?: string; letter?: string;
};

const CONTACT: Record<string, string> = { name: 'имя', phone: 'телефон', email: 'email' };
const because = (d: Data) => (d.reason ? `Причина: ${d.reason}` : '');
const money = (d: Data) => (typeof d.amount === 'number' ? formatRub(d.amount) : '');
const status = (s?: string) => (SHIPMENT_STATUS_LABEL[s as keyof typeof SHIPMENT_STATUS_LABEL] ?? s ?? '').toLowerCase();
const join = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join('. ');

/** Что было, что стало: контакты — по полям, адрес — строкой */
function change(d: Data) {
  if (typeof d.before === 'string' || typeof d.after === 'string') return `Было: ${d.before}. Стало: ${d.after}`;
  return Object.entries(d.after ?? {}).map(([k, v]) => `${CONTACT[k] ?? k}: ${(d.before as Record<string, string> | undefined)?.[k] ?? '—'} → ${v}`).join('; ');
}

function returned(d: Data) {
  const qty = d.items?.reduce((n, i) => n + i.qty, 0) ?? 0;
  return [money(d), qty > 0 && `${qty} ${plural(qty, 'вещь', 'вещи', 'вещей')}`, d.withDelivery && 'с доставкой'].filter(Boolean).join(', ');
}

/** Название действия и короткое пояснение. Незнакомое действие остаётся строкой без подробностей: сырые данные на экран не выводим */
const ACTIONS: Record<string, [string, ((d: Data) => string)?]> = {
  'order.recipient.update': ['Изменены данные получателя', change],
  'order.address.update': ['Изменён адрес доставки', change],
  'order.delivery.sync': ['Статус запрошен в СДЭК', (d) => (d.from === d.to ? `Не изменился: ${status(d.to)}` : `${status(d.from)} → ${status(d.to)}`)],
  'order.letter.resend': ['Письмо отправлено ещё раз', (d) => `«${d.letter}» на ${d.to}`],
  'order.note.add': ['Добавлена заметка'],
  'order.cancel.admin': ['Отправление отменено', because],
  'order.refund.admin': ['Оформлен возврат денег', (d) => join(returned(d), because(d))],
  'order.refund.refused': ['Платёжный сервис отклонил возврат', (d) => d.reason ?? ''],
  'order.refund.retry': ['Возврат отправлен повторно', money],
  'order.refund.settled': ['Отмечено: деньги уже вернули в кабинете ЮKassa', money],
  'order.refund.send': ['Возврат отправлен после проверки кабинета ЮKassa', money],
  'order.partial.settled': ['Отмечено: за невручённые вещи возвращать нечего'],
  'order.payment.sync': ['Оплата проверена в ЮKassa'],
  'return.approve': ['Возврат согласован', (d) => join(RETURN_METHOD_LABEL[d.method as keyof typeof RETURN_METHOD_LABEL], money(d), d.note)],
  'return.reject': ['В возврате отказано', because],
  'return.received': ['Поставщик отметил: вещь получена'],
  'return.refund': ['Решено вернуть деньги по заявке', returned],
  'return.refund.refused': ['Платёжный сервис отклонил возврат по заявке', (d) => d.reason ?? ''],
  'shipment.confirmed': ['Поставщик подтвердил заказ'],
  'shipment.packed': ['Поставщик упаковал заказ'],
  'shipment.reject': ['Поставщик отказался от заказа', (d) => join(because(d), d.outOfStock?.length ? `Нет в наличии: ${d.outOfStock.join(', ')}` : '')],
  'shipment.waybill': ['Поставщик создал накладную СДЭК'],
  'shipment.print_waybills': ['Поставщик распечатал накладную'],
  'shipment.print_labels': ['Поставщик распечатал этикетку'],
  'shipment.print_act': ['Поставщик распечатал акт для СДЭК'],
  'premium.lead.order': ['Заказ создан по премиум-заявке'],
  'premium.lead.order_link': ['Ссылка на оплату отправлена ещё раз'],
};

/** Строка журнала для карточки заказа: no — отправление, если действие о нём */
export function journalLine(r: Row, no: number | null) {
  const d = (r.data ?? {}) as Data;
  const [title, text] = ACTIONS[r.action] ?? ['Другое действие с заказом'];
  const who = !r.actor ? (d.via === 'partner_api' ? 'API поставщика' : 'аккаунт удалён') : r.actor.deletedAt ? 'аккаунт удалён' : r.actor.email;
  return { at: r.at, who, no, title, text: text?.(d) ?? '' };
}
