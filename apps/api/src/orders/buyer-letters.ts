import { OPEN_RETURN, RETURN_DAYS, RETURN_METHOD_LABEL, SHIPMENT_FLOW, UNDELIVERED_SHIPMENT, cdekTrackUrl, dateRu, formatRub, plural, returnMoneyUntil, returnUntil, sellerFault } from '@aesculap/shared';
import type { Order, Prisma, Shipment } from '@prisma/client';
import type { MailTemplateKey, MailVars } from '../common/mail-templates';
import { config } from '../config';
import { paidApart } from './return-view';

/** Событие отправления со всем, что нужно для писем и уведомлений о нём */
export const NEWS = {
  return: true,
  shipment: {
    include: {
      order: { include: { user: { select: { email: true, deletedAt: true } } } },
      supplier: true,
      items: { select: { id: true, qty: true, returnedQty: true } },
      events: { orderBy: { at: 'asc' } },
      refunds: { where: { status: { not: 'canceled' } }, select: { idempotenceKey: true, amount: true, goodsAmount: true, request: true, createdAt: true } },
      // Для событий, записанных раньше, чем в них появилась ссылка на заявку
      returns: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
  },
} satisfies Prisma.ShipmentEventInclude;
export type News = Prisma.ShipmentEventGetPayload<{ include: typeof NEWS }>;

export type Letter = { key: MailTemplateKey; vars: Record<string, string | number | null | undefined> };
const letter = <K extends MailTemplateKey>(key: K, vars: MailVars<K>): Letter => ({ key, vars: vars as Letter['vars'] });

const CLOSED = ['cancelled', 'rejected'];
const orderUrl = (number: string) => `${config.webOrigin}/account/orders/${number}`;

/** Что известно о событии на эту минуту — общее для писем покупателю и сообщений поставщику и поддержке */
export function newsFacts(e: News) {
  const s = e.shipment;
  const r = e.return ?? s.returns[0];
  const closed = CLOSED.includes(s.status);
  /** По закону деньги — за десять дней от заявки. После спора этот день мог уже пройти: обещать его нельзя */
  const until = r ? returnMoneyUntil(r.createdAt) : null;
  return {
    s, r, closed,
    number: `${s.order.number}-${s.no}`,
    /** Деньги за всё отправление уже возвращены или возвращаются */
    paidBack: closed || s.items.every((i) => i.returnedQty >= i.qty),
    /** Вещь ушла от покупателя: при отказе её нужно отправить обратно */
    gone: Boolean(r && (r.sentAt || r.receivedAt)),
    deadline: until && until > new Date() ? dateRu(until, {}) : null,
    money: r ? r.amount + (r.withDelivery ? s.deliveryPrice : 0) : 0,
    partly: s.events.some((x) => x.status === 'delivered_partial'),
    /** Невручённая часть пропала на обратном пути: покупателя это не касается */
    part: s.status === 'delivered',
    before: s.events.filter((x) => x.at < e.at && ([...SHIPMENT_FLOW, ...UNDELIVERED_SHIPMENT] as string[]).includes(x.status)).at(-1)?.status ?? '',
    refund: s.refunds.find((x) => (x.request as { eventId?: string } | null)?.eventId === e.id),
  };
}

/**
 * Письмо покупателю о событии. Данные — нынешние: то же письмо поддержка отправляет повторно. null — письма нет: событие
 * не для покупателя или обстоятельства изменились, и звать его за посылкой уже нельзя.
 */
export function buyerLetter(e: News, now = new Date()): Letter | null {
  const { s, r, number, paidBack, gone, deadline, money, partly, part, refund } = newsFacts(e);
  const base = { 'shipment.number': number, orderUrl: orderUrl(s.order.number) };
  const track = s.trackNo ? { trackNo: s.trackNo, trackUrl: cdekTrackUrl(s.trackNo) } : { trackNo: 'появится в заказе', trackUrl: base.orderUrl };
  switch (e.status) {
    case 'cancelled':
    case 'rejected':
      return letter('order.shipment_cancelled', {
        'shipment.number': number,
        reason: e.note ?? '',
        refundNote: s.refunds.some((x) => x.idempotenceKey === `cancel:${s.id}`) ? 'Деньги вернутся на карту или счёт СБП, обычно в течение нескольких дней.' : '',
      });
    case 'handed_over':
      return paidBack ? null : letter('order.handed_over', { ...base, ...track, address: s.address, eta: s.eta && s.eta > now ? dateRu(s.eta, {}) : 'уточняется' });
    case 'ready_for_pickup':
      if (paidBack) return null;
      // Курьерскую доставку СДЭК может перевести на пункт: адрес заказа тогда домашний
      return letter('order.ready_for_pickup', { ...base, ...track, address: s.deliveryType === 'pvz' ? s.address : 'пункт выдачи СДЭК, адрес откроется по ссылке ниже', keepUntil: s.keepUntil ? `Посылка ждёт вас до ${dateRu(s.keepUntil, {})}, потом уедет обратно.` : '' });
    case 'delivered':
      if (paidBack) return null;
      return letter('order.delivered', {
        ...base, ...track,
        rest: partly ? '\n\nВы забрали не все вещи. Деньги за остальные вернём без заявки: поддержка уже знает.' : '',
        returnDays: String(RETURN_DAYS),
        returnUntil: dateRu(returnUntil(s.deliveredAt ?? e.at, 'fit'), {}),
        seller: `${s.supplier.legalName}, ИНН ${s.supplier.inn}`,
        returnAddress: s.supplier.returnAddress || s.supplier.warehouseAddress || 'пришлём после заявки',
      });
    case 'returning':
    case 'lost':
      if (paidBack || part) return null;
      return letter('order.delivery_failed', {
        ...base, ...track,
        what: e.status === 'lost' ? 'СДЭК сообщил, что посылка утрачена' : 'СДЭК не смог вручить посылку, она едет обратно к поставщику',
        reason: e.note ?? '',
      });
    case 'return_accepted': {
      if (!r) return null;
      const pickup = r.method === 'pickup';
      const by = pickup ? 'Вещь заберёт курьер поставщика, он свяжется с вами.' : `Отправьте вещь ${r.method === 'post' ? 'Почтой России' : 'через СДЭК'} на адрес: ${r.address}.`;
      const pays = pickup ? '' : sellerFault(r.kind) ? 'Дорогу оплачивает поставщик: оформите отправку «за счёт получателя».' : 'Дорогу оплачиваете вы. Если удобнее отправить иначе, можно и так: главное, чтобы вещь дошла.';
      return letter('order.return_address', {
        ...base,
        method: RETURN_METHOD_LABEL[r.method as keyof typeof RETURN_METHOD_LABEL] ?? '',
        instructions: [by, pays].filter(Boolean).join('\n'),
        note: r.note ? `Комментарий ${e.bySupport ? 'поддержки' : 'поставщика'}: ${r.note}` : '',
        next: pickup ? 'Когда отдадите вещь курьеру, отметьте это в заказе' : 'Когда отправите, откройте заказ, нажмите «Вещь отправлена» и укажите трек-номер',
        moneyWhen: deadline ? `не позже ${deadline}` : 'сразу, как поставщик получит вещь',
      });
    }
    case 'return_refunded':
      return letter('order.return_approved', { ...base, amount: formatRub(money) });
    case 'return_rejected': {
      // Заблокированный поставщик об отказе не узнает: обратную отправку устраивает поддержка
      const back = !gone ? '' : s.supplier.status === 'blocked' ? ' Вещь вернётся к вам: поддержка договорится об отправке и напишет вам.' : r?.receivedAt ? ' Вещь вернётся к вам: поставщик свяжется с вами и договорится об отправке.' : ' Когда вещь дойдёт до поставщика, он отправит её вам обратно.';
      const next = e.bySupport ? 'Это решение поддержки. Если появились новые факты, ответьте на это письмо.' : 'Если вы не согласны, нажмите в заказе «Оспорить отказ» или ответьте на это письмо — разберёмся.';
      return letter('order.return_rejected', { ...base, reason: r?.rejectReason ?? e.note ?? '', next: next + back });
    }
    case 'return_reopened':
    case 'refund_refused':
      return letter('order.return_delayed', base);
    case 'refund_manual':
      return refund ? letter('order.refund_sent', { ...base, amount: formatRub(refund.amount) }) : null;
    case 'return_disputed':
      return letter('order.return_disputed', { ...base, reason: r?.disputeReason ?? e.note ?? '' });
    default:
      return null;
  }
}

/** На каком шаге заявки письмо о ней ещё верно */
const RETURN_STEP: Record<string, string[]> = { return_accepted: ['approved'], return_refunded: ['refunded'], return_rejected: ['rejected'], return_disputed: ['disputed'], return_reopened: OPEN_RETURN };

/** Письмо всё ещё правда: посылка и заявка с тех пор не ушли дальше. «Можно забирать» после вручения только запутает */
export function stillTrue(e: News) {
  const s = e.shipment;
  const step = RETURN_STEP[e.status];
  if (step) {
    const r = e.return ?? s.returns[0];
    return Boolean(r) && step.includes(r.status) && !paidApart(r, s);
  }
  if (e.status === 'refund_manual') return true;
  // Срок хранения вышел: посылку могли уже отправить обратно, хотя СДЭК этого ещё не сообщил
  if (e.status === 'ready_for_pickup' && s.keepUntil && s.keepUntil < new Date()) return false;
  // «Возврат задерживается» — пока его не оформили снова
  if (e.status === 'refund_refused') return !s.refunds.some((x) => x.createdAt > e.at);
  // Неоплаченный заказ отменяется молча: письма о нём не было
  if (CLOSED.includes(e.status) && !s.paidAt) return false;
  return s.status === e.status || (e.status === 'handed_over' && s.status === 'in_transit');
}

/** О чём письмо: посылка, одна из заявок на возврат или деньги без заявки. По каждому верно только последнее */
export const letterTopic = (e: News) => {
  const about = e.returnId ?? (e.status.startsWith('return_') ? e.shipment.returns[0]?.id : e.status.startsWith('refund_') ? 'refund' : 'parcel');
  return `${e.shipmentId}:${about}`;
};

type PaidOrder = Pick<Order, 'number' | 'total'> & { shipments: Pick<Shipment, 'status' | 'eta'>[] };
/** «Заказ оплачен»: отменённые отправления уже не приедут, обещать их нельзя. null — отменены все */
export function paidLetter(o: PaidOrder): Letter | null {
  const live = o.shipments.filter((s) => !CLOSED.includes(s.status));
  if (!live.length) return null;
  return letter('order.paid', {
    'order.number': o.number,
    'order.total': formatRub(o.total),
    shipments: `${live.length} ${plural(live.length, 'отправление', 'отправления', 'отправлений')}`,
    eta: dateRu(new Date(Math.max(...live.map((s) => s.eta?.getTime() ?? 0))), {}),
    orderUrl: orderUrl(o.number),
  });
}
