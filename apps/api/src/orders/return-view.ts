import { OPEN_RETURN, RETURN_ANSWER_DAYS, RETURN_MONEY_DAYS, UNDELIVERED_SHIPMENT, returnMoneyUntil, sellerFault } from '@aesculap/shared';
import type { Prisma, PrismaClient, ReturnRequest, ReturnStatus, Shipment, ShipmentItem, ShipmentStatus, SupplierStatus } from '@prisma/client';

const DAY = 86_400_000;
export const OPEN_RETURNS = OPEN_RETURN as ReturnStatus[];
export const returnLines = (r: { items: Prisma.JsonValue }) => (r.items ?? []) as { itemId: string; qty: number }[];
/** Столько денег вернётся: вещи и, если виноват продавец, доставка заказа */
export const returnMoney = (r: { amount: number; withDelivery: boolean }, s: { deliveryPrice: number }) => r.amount + (r.withDelivery ? s.deliveryPrice : 0);
/** До десятого дня остаётся три: деньги должна проверить поддержка, иначе закон будет нарушен */
export const RETURN_HURRY_DAYS = RETURN_MONEY_DAYS - RETURN_ANSWER_DAYS;

/** Что поставщик может отметить сам: вещь дошла. В споре — если поддержке заявку передал таймер, а вещь доехала после */
export const RECEIVABLE = { OR: [{ status: { in: ['approved', 'sent'] } }, { status: 'disputed', approvedAt: { not: null }, receivedAt: null }] } satisfies Prisma.ReturnRequestWhereInput;
const canReceive = (r: ReturnRequest) => ['approved', 'sent'].includes(r.status) || (r.status === 'disputed' && Boolean(r.approvedAt) && !r.receivedAt);

/** Ход за поставщиком: ответить на заявку, прислать курьера, отметить вещь или вернуть деньги */
export const SUPPLIER_TURN = { OR: [{ status: { in: ['requested', 'sent', 'received'] } }, { status: 'approved', method: 'pickup' }] } satisfies Prisma.ReturnRequestWhereInput;
export const supplierTurn = (r: { status: ReturnStatus; method: string | null }) => ['requested', 'sent', 'received'].includes(r.status) || (r.status === 'approved' && r.method === 'pickup');

/** Кабинет закрыт: свои заказы и возвраты поставщик уже не ведёт */
export const OF_BLOCKED = { supplier: { status: 'blocked' } } satisfies Prisma.ShipmentWhereInput;

/** Сколько вернуть по заявке: считается по её составу, как и сами деньги */
export const returnTerms = (r: { items: Prisma.JsonValue; kind: string }, items: { id: string; price: number }[], deliveryBack: boolean) => ({
  amount: returnLines(r).reduce((sum, x) => sum + (items.find((i) => i.id === x.itemId)?.price ?? 0) * x.qty, 0),
  withDelivery: sellerFault(r.kind) && !deliveryBack,
});

/** Вещи из заявки ещё не возвращены другим путём: иначе спорить не о чем, вернуть деньги по ней нельзя */
export const stillOwed = (r: { items: Prisma.JsonValue }, items: { id: string; qty: number; returnedQty: number }[]) =>
  returnLines(r).every((x) => items.some((i) => i.id === x.itemId && i.qty - i.returnedQty >= x.qty));

type Around = { items: { id: string; qty: number; returnedQty: number }[]; events: { status: string; returnId: string | null }[] };
/**
 * В возврате отказали, а деньги потом вернула поддержка. По количеству это видно, только когда вернули за все такие вещи:
 * из двух одинаковых могли вернуть и за другую. Поэтому возврат из карточки заказа запоминает заявку в своём событии.
 */
export const paidApart = (r: Pick<ReturnRequest, 'id' | 'status' | 'items'>, s: Around) =>
  r.status === 'rejected' &&
  (s.events.some((e) => e.status === 'refund_manual' && e.returnId === r.id) || returnLines(r).every((x) => s.items.some((i) => i.id === x.itemId && i.returnedQty >= i.qty)));
/** Вещи из отклонённой заявки ушли от покупателя, а деньги за них не вернули: поставщик должен отправить их обратно */
export const sendBack = (r: Pick<ReturnRequest, 'id' | 'status' | 'sentAt' | 'receivedAt' | 'items'>, s: Around) => r.status === 'rejected' && Boolean(r.sentAt || r.receivedAt) && !paidApart(r, s);
/** Столько после отказа в возврате вещь может ещё ехать или ждать отправки обратно: поставщик видит контакты покупателя */
export const SEND_BACK_MS = 30 * DAY;

/** Заявка на возврат на экранах покупателя, поставщика и поддержки */
export function returnView(r: ReturnRequest, s: Shipment & { items: ShipmentItem[]; events: Around['events']; returns: { status: ReturnStatus }[]; supplier: { status: SupplierStatus } }) {
  return {
    id: r.id, status: r.status, kind: r.kind, amount: returnMoney(r, s), withDelivery: r.withDelivery, reason: r.reason, rejectReason: r.rejectReason, disputeReason: r.disputeReason,
    method: r.method, address: r.address, note: r.note, trackNo: r.trackNo, createdAt: r.createdAt, approvedAt: r.approvedAt, sentAt: r.sentAt, receivedAt: r.receivedAt, decidedAt: r.decidedAt,
    moneyUntil: returnMoneyUntil(r.createdAt),
    items: returnLines(r).map((x) => ({ ...x, title: s.items.find((i) => i.id === x.itemId)?.title ?? '' })),
    /** Покупатель передумал: пока вещь у него */
    canCancel: ['requested', 'approved', 'disputed'].includes(r.status) && !r.sentAt && !r.receivedAt,
    canReceive: canReceive(r),
    /** Отказала поддержка: спорить больше не с кем. После отказа поставщика отметки о споре нет */
    final: r.status === 'rejected' && Boolean(r.disputedAt),
    sendBack: sendBack(r, s),
    /** Поставщик заблокирован и об отказе не узнает: об отправке договаривается поддержка */
    sendBackBySupport: sendBack(r, s) && s.supplier.status === 'blocked',
    paidApart: paidApart(r, s),
    /** Не согласен с отказом поставщика — пока нет другой открытой заявки */
    canAppeal: r.status === 'rejected' && !r.disputedAt && stillOwed(r, s.items) && !paidApart(r, s) && !s.returns.some((x) => OPEN_RETURN.includes(x.status)),
  };
}

/** Начало причины спора, дальше — слова покупателя: в письма сотрудникам их не берём, в них бывают имена и телефоны */
export const APPEALED = 'Покупатель не согласен с отказом';

const hurry = (now: Date) => new Date(now.getTime() - RETURN_HURRY_DAYS * DAY);
/** Срок денег подходит, а вещь в пути, у поставщика или ждёт его курьера. Не отправил сам покупатель — ждём его */
export const moneyLate = (now: Date) => ({ createdAt: { lt: hurry(now) }, OR: [{ status: { in: ['sent', 'received'] } }, { status: 'approved', method: 'pickup' }] }) satisfies Prisma.ReturnRequestWhereInput;

/** Вручена часть посылки, и поддержка ещё не решила с деньгами за остальное: решив, она отмечает событие. Вернули за всё — решать нечего */
export const partialOpenWhere = (prisma: PrismaClient) =>
  ({ events: { some: { status: 'delivered_partial', bySupport: false } }, items: { some: { returnedQty: { lt: prisma.shipmentItem.fields.qty } } } }) satisfies Prisma.ShipmentWhereInput;
export const partialOpen = (s: { status: string; events: { status: string; bySupport: boolean }[]; items: { qty: number; returnedQty: number }[] }) =>
  s.status === 'delivered' && s.events.some((e) => e.status === 'delivered_partial' && !e.bySupport) && s.items.some((i) => i.returnedQty < i.qty);

/** Не подтверждены за сутки или не отгружены в срок */
export const overdueWhere = (now: Date) => ({ OR: [{ status: 'new', paidAt: { lt: new Date(now.getTime() - DAY) } }, { status: { in: ['confirmed', 'packed'] }, shipBy: { lt: now } }] }) satisfies Prisma.ShipmentWhereInput;

/**
 * «Проблемные» отправления, одно условие для списка заказов и счётчика на главной админки: не подтверждены за сутки,
 * не отгружены в срок, не вручены целиком или частью и деньги не возвращены, возврат ждёт решения поддержки, дальше должен
 * действовать поставщик, а он заблокирован. Новые отправления заблокированного сюда не входят: их в ту же минуту отменит sweep.
 */
export function problemWhere(prisma: PrismaClient, now = new Date()): Prisma.ShipmentWhereInput {
  return {
    OR: [
      overdueWhere(now),
      { status: { in: UNDELIVERED_SHIPMENT as ShipmentStatus[] }, items: { some: { returnedQty: { lt: prisma.shipmentItem.fields.qty } } } },
      { status: 'delivered', ...partialOpenWhere(prisma) },
      { returns: { some: { OR: [{ status: 'disputed' }, moneyLate(now)] } } },
      { ...OF_BLOCKED, OR: [{ status: { in: ['confirmed', 'packed'] } }, { returns: { some: SUPPLIER_TURN } }] },
    ],
  };
}

type Checked = Pick<Shipment, 'status' | 'paidAt' | 'shipBy'> & { supplier: { status: SupplierStatus }; items: { qty: number; returnedQty: number }[]; returns: Pick<ReturnRequest, 'status' | 'method' | 'createdAt'>[]; events: { status: string; bySupport: boolean }[] };
/** Почему отправление «проблемное» — те же условия, что в problemWhere, словами для списка заказов */
export function problemOf(s: Checked, now = new Date()): string | null {
  if (s.returns.some((r) => r.status === 'disputed')) return 'Возврат ждёт решения поддержки';
  if (s.returns.some((r) => r.createdAt < hurry(now) && (['sent', 'received'].includes(r.status) || (r.status === 'approved' && r.method === 'pickup')))) return 'Подходит срок денег за возврат';
  if (UNDELIVERED_SHIPMENT.includes(s.status) && s.items.some((i) => i.returnedQty < i.qty)) return 'Не вручён, деньги не возвращены';
  if (partialOpen(s)) return 'Вручена часть вещей, деньги за остальное не возвращены';
  if (s.supplier.status === 'blocked') {
    if (['confirmed', 'packed'].includes(s.status)) return 'Поставщик заблокирован: отмените отправление или верните поставщику доступ';
    if (s.returns.some(supplierTurn)) return 'Поставщик заблокирован: закончите возврат за него или верните поставщику доступ';
  }
  if (s.status === 'new' && s.paidAt && s.paidAt < new Date(now.getTime() - DAY)) return 'Не подтверждён больше суток';
  if (['confirmed', 'packed'].includes(s.status) && s.shipBy && s.shipBy < now) return 'Срок отгрузки прошёл';
  return null;
}
