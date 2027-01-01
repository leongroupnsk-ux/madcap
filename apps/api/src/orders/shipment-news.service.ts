import { Injectable, Logger } from '@nestjs/common';
import { RETURN_DAYS, RETURN_KIND_LABEL, RETURN_METHOD_LABEL, SHIPMENT_FLOW, UNDELIVERED_SHIPMENT, cdekTrackUrl, dateRu, formatRub, returnMoneyUntil, returnUntil, sellerFault, type NotifyEvent } from '@aesculap/shared';
import type { Prisma } from '@prisma/client';
import { AlertService } from '../common/alert.service';
import { MailTemplatesService } from '../common/mail-templates.service';
import { PrismaService } from '../common/prisma.service';
import { config } from '../config';
import { NotificationsService } from '../notifications/notifications.service';

const MIN = 60_000;
const DAY = 86_400_000;

/** О каких событиях отправления узнают покупатель, поставщик или поддержка. Остальные только в истории заказа */
const ANNOUNCED = [
  'cancelled', 'rejected', 'handed_over', 'in_transit', 'ready_for_pickup', 'delivered', 'delivered_partial', 'delivered_anyway', 'returning', 'returned', 'lost',
  'return_requested', 'return_accepted', 'return_sent', 'return_refunded', 'return_rejected', 'return_disputed', 'return_cancelled', 'return_reopened', 'refund_manual', 'refund_refused',
] as const;
type Announced = (typeof ANNOUNCED)[number];

const FULL = {
  return: true,
  shipment: {
    include: {
      order: true,
      supplier: true,
      items: { select: { qty: true, returnedQty: true } },
      events: { orderBy: { at: 'asc' } },
      refunds: { where: { status: { not: 'canceled' } }, select: { idempotenceKey: true, amount: true, goodsAmount: true, request: true } },
      // Для событий, записанных раньше, чем в них появилась ссылка на заявку
      returns: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
  },
} satisfies Prisma.ShipmentEventInclude;
type News = Prisma.ShipmentEventGetPayload<{ include: typeof FULL }>;

/**
 * Письма и уведомления о событиях отправления. Событие пишется в той же транзакции, что и новый статус, а сообщаем
 * о нём после неё: сбой между ними сообщение не теряет — sweep дошлёт. Отметка notifiedAt ставится последней.
 */
@Injectable()
export class ShipmentNewsService {
  private readonly logger = new Logger('News');

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailTemplatesService,
    private readonly notifications: NotificationsService,
    private readonly alerts: AlertService,
  ) {}

  /** Рассказать о событиях. Ошибок не бросает: дело уже сделано, а чего не вышло сейчас, повторит sweep */
  async announce(...ids: (string | null | undefined)[]) {
    for (const id of ids) {
      if (!id) continue;
      await this.one(id).catch((e: Error) => this.logger.error(`событие ${id}: ${e.message}`));
    }
  }

  /** Сбой между записью события и сообщением о нём. Две минуты — чтобы не обогнать запрос, который сообщает сейчас */
  async sweep(now = new Date()) {
    const silent = await this.prisma.shipmentEvent.findMany({
      where: { status: { in: [...ANNOUNCED] }, notifiedAt: null, at: { lt: new Date(now.getTime() - 2 * MIN), gt: new Date(now.getTime() - 3 * DAY) } },
      orderBy: { at: 'asc' },
      select: { id: true },
      take: 100,
    });
    await this.announce(...silent.map((e) => e.id));
    return silent.length;
  }

  private async one(id: string) {
    const e = await this.prisma.shipmentEvent.findUnique({ where: { id }, include: FULL });
    if (!e || e.notifiedAt) return;
    if ((ANNOUNCED as readonly string[]).includes(e.status)) await this.tell(e, e.status as Announced);
    await this.prisma.shipmentEvent.update({ where: { id }, data: { notifiedAt: new Date() } });
  }

  private async tell(e: News, status: Announced): Promise<unknown> {
    const s = e.shipment;
    const to = s.order.recipientEmail;
    const number = `${s.order.number}-${s.no}`;
    const base = { 'shipment.number': number, orderUrl: `${config.webOrigin}/account/orders/${s.order.number}` };
    const track = s.trackNo ? { trackNo: s.trackNo, trackUrl: cdekTrackUrl(s.trackNo) } : { trackNo: 'появится в заказе', trackUrl: base.orderUrl };
    const supplier = (event: NotifyEvent, title: string, body: string) => this.notifications.notify(s.supplierId, event, { title, body, link: `/supplier/orders/${s.id}` });
    const support = (subject: string, text: string) => this.alerts.send(subject, `${text}\n${config.webOrigin}/admin/orders/${s.order.number}`);
    const r = e.return ?? s.returns[0];
    const closed = ['cancelled', 'rejected'].includes(s.status);
    /** Деньги за всё отправление уже возвращены или возвращаются */
    const paidBack = closed || s.items.every((i) => i.returnedQty >= i.qty);
    /** Вещь ушла от покупателя: при отказе её нужно отправить обратно */
    const gone = Boolean(r && (r.sentAt || r.receivedAt));
    /** По закону деньги — за десять дней от заявки. После спора этот день мог уже пройти: обещать его нельзя */
    const until = r ? returnMoneyUntil(r.createdAt) : null;
    const deadline = until && until > new Date() ? dateRu(until, {}) : null;
    const payBy = deadline ? `верните деньги до ${deadline}` : 'сразу верните деньги: законный срок уже прошёл';
    const money = r ? r.amount + (r.withDelivery ? s.deliveryPrice : 0) : 0;

    /** Деньги вернули за всё, а посылка едет к покупателю: не зовём её забирать, остановить может только поддержка */
    const stop = (where: string) => support(`Деньги возвращены, а посылка ${where}: заказ ${number}`, 'Покупателю вернули деньги за всё отправление. Оформите возврат посылки отправителю в личном кабинете СДЭК.');
    const partly = s.events.some((x) => x.status === 'delivered_partial');
    const before = s.events.filter((x) => x.at < e.at && ([...SHIPMENT_FLOW, ...UNDELIVERED_SHIPMENT] as string[]).includes(x.status)).at(-1)?.status ?? '';

    switch (status) {
      case 'cancelled':
      case 'rejected': {
        await this.mail.later('order.shipment_cancelled', to, {
          'shipment.number': number,
          reason: e.note ?? '',
          refundNote: s.refunds.some((x) => x.idempotenceKey === `cancel:${s.id}`) ? 'Деньги вернутся на карту или счёт СБП, обычно в течение нескольких дней.' : '',
        });
        // О своём отказе поставщик и так знает
        if (status === 'rejected') return;
        const [what, stock] =
          before === 'lost' ? ['посылка утрачена', 'Она не вернётся, остаток не меняйте.']
          : before === 'returned' ? ['посылка уже у вас', 'Если ещё не добавили вещи в остаток, добавьте один раз.']
          : s.handedOverAt ? ['посылка уже в СДЭК', 'Когда посылка вернётся к вам, поправьте остаток.']
          : [before === 'packed' ? 'посылку не сдавайте' : 'не собирайте его', s.supplier.status === 'active' ? 'Вещи снова в продаже.' : 'Вещи вернулись в остаток.'];
        return supplier('order_problem', `Заказ № ${number} отменён — ${what}`, `Причина: ${e.note}. ${stock}`);
      }
      case 'handed_over':
        if (paidBack) return stop('уехала к покупателю');
        return this.mail.later('order.handed_over', to, { ...base, ...track, address: s.address, eta: s.eta && s.eta > e.at ? dateRu(s.eta, {}) : 'уточняется' });
      case 'in_transit':
        // СДЭК отозвал невручение. Об обычной приёмке поддержка уже знает от «передан»
        return paidBack && UNDELIVERED_SHIPMENT.includes(before) ? stop('снова едет к покупателю') : undefined;
      case 'ready_for_pickup':
        if (paidBack) return stop('ждёт покупателя в пункте');
        // Курьерскую доставку СДЭК может перевести на пункт: адрес заказа тогда домашний
        return this.mail.later('order.ready_for_pickup', to, { ...base, ...track, address: s.deliveryType === 'pvz' ? s.address : 'пункт выдачи СДЭК, адрес откроется по ссылке ниже', keepUntil: s.keepUntil ? `Посылка ждёт вас до ${dateRu(s.keepUntil, {})}, потом уедет обратно.` : '' });
      case 'delivered':
        // Деньги вернули, пока посылка ехала или числилась невручённой, а она дошла
        if (paidBack) return this.tell(e, 'delivered_anyway');
        return this.mail.later('order.delivered', to, {
          ...base, ...track,
          rest: partly ? '\n\nВы забрали не все вещи. Деньги за остальные вернём без заявки: поддержка уже знает.' : '',
          returnDays: String(RETURN_DAYS),
          returnUntil: dateRu(returnUntil(s.deliveredAt ?? e.at, 'fit'), {}),
          seller: `${s.supplier.legalName}, ИНН ${s.supplier.inn}`,
          returnAddress: s.supplier.returnAddress || s.supplier.warehouseAddress || 'пришлём после заявки',
        });
      case 'delivered_partial':
        await supplier('order_problem', `Вручена часть заказа № ${number}`, 'Остальное едет обратно к вам. Когда посылка вернётся, проверьте вещи и поправьте остаток.');
        // Деньги вернули за всё ещё раньше: об этом только что сказал сигнал о вручении
        if (paidBack) return;
        return support(`Вручена часть заказа ${number}`, 'Покупатель забрал не все вещи, остальные едут обратно к поставщику. Уточните, какие, и верните за них деньги в карточке заказа. Пока вы этого не решите, заказ в списке «Проблемные».');
      case 'delivered_anyway':
        return support(`Вручена посылка, за которую вернули деньги: заказ ${number}`, `Деньги покупателю возвращены, а СДЭК вручил ${partly ? 'часть посылки, остальное едет обратно к поставщику' : 'посылку'}. Свяжитесь с покупателем: ${partly ? 'вручённые вещи' : 'вещи'} нужно вернуть поставщику или оплатить.`);
      case 'returning':
      case 'lost': {
        const lost = status === 'lost';
        const why = e.note ? ` (${e.note})` : '';
        // Невручённая часть пропала на обратном пути: покупателя это не касается
        const part = s.status === 'delivered';
        if (!paidBack && !part) await this.mail.later('order.delivery_failed', to, {
          ...base, ...track,
          what: lost ? 'СДЭК сообщил, что посылка утрачена' : 'СДЭК не смог вручить посылку, она едет обратно к поставщику',
          reason: e.note ?? '',
        });
        await supplier('order_problem', lost ? `Посылка по заказу № ${number} утрачена в СДЭК` : `Заказ № ${number} не вручён, посылка едет обратно`, `${e.note ? `Причина: ${e.note}. ` : ''}${lost ? 'Поддержка уже знает и оформит претензию.' : 'Когда она вернётся, проверьте вещи и поправьте остаток.'}`);
        return support(`${lost ? 'Утрачена посылка' : 'Не вручён'}: заказ ${number}`, `${lost ? 'СДЭК потерял или утилизировал посылку' : 'Посылка едет обратно к поставщику'}${why}. ${paidBack || part ? `${part ? 'Это часть заказа, которую покупатель не забрал.' : 'Деньги покупателю уже возвращены.'}${lost ? ' Оформите претензию в СДЭК.' : ''}` : 'Свяжитесь с покупателем и верните деньги: заказ в списке «Проблемные», пока возврат не оформлен.'}`);
      }
      case 'returned':
        if (s.events.some((x) => x.status === 'lost')) await support(`Утраченная посылка нашлась: заказ ${number}`, 'СДЭК вернул её поставщику. Если оформили претензию, отзовите её.');
        return supplier('order_problem', closed ? `Посылка по отменённому заказу № ${number} вернулась` : `Невручённая посылка по заказу № ${number} вернулась`, 'Проверьте вещи и поправьте остаток, чтобы их снова можно было купить.');
      case 'return_requested':
        if (!r) return;
        return supplier('return', `Заявка на возврат по заказу № ${number}`, `${RETURN_KIND_LABEL[r.kind]}: ${r.reason}. К возврату ${formatRub(money)}. Ответьте в течение 3 дней, иначе решит поддержка.`);
      case 'return_accepted': {
        if (!r) return;
        const pickup = r.method === 'pickup';
        const by = pickup ? 'Вещь заберёт курьер поставщика, он свяжется с вами.' : `Отправьте вещь ${r.method === 'post' ? 'Почтой России' : 'через СДЭК'} на адрес: ${r.address}.`;
        const pays = pickup ? '' : sellerFault(r.kind) ? 'Дорогу оплачивает поставщик: оформите отправку «за счёт получателя».' : 'Дорогу оплачиваете вы. Если удобнее отправить иначе, можно и так: главное, чтобы вещь дошла.';
        await this.mail.later('order.return_address', to, {
          ...base,
          method: RETURN_METHOD_LABEL[r.method as keyof typeof RETURN_METHOD_LABEL] ?? '',
          instructions: [by, pays].filter(Boolean).join('\n'),
          note: r.note ? `Комментарий ${e.bySupport ? 'поддержки' : 'поставщика'}: ${r.note}` : '',
          next: pickup ? 'Когда отдадите вещь курьеру, отметьте это в заказе' : 'Когда отправите, откройте заказ, нажмите «Вещь отправлена» и укажите трек-номер',
          moneyWhen: deadline ? `не позже ${deadline}` : 'сразу, как поставщик получит вещь',
        });
        if (!e.bySupport) return;
        return supplier(
          'return',
          `Поддержка согласовала возврат по заказу № ${number}`,
          pickup ? `Заберите вещь у покупателя: свяжитесь с ним, контакты в заказе. Когда получите её, отметьте это в заказе и ${payBy}.` : `Покупатель отправит вещь ${r.method === 'post' ? 'Почтой России' : 'через СДЭК'} на адрес: ${r.address}. Когда получите её, отметьте это в заказе и ${payBy}.`,
        );
      }
      case 'return_sent':
        return supplier('return', r?.method === 'pickup' ? `Покупатель отдал вещь курьеру по заказу № ${number}` : `Покупатель отправил вещь по заказу № ${number}`, `${r?.trackNo ? `Трек-номер: ${r.trackNo}. ` : ''}Когда получите её, отметьте это в заказе и ${payBy}.`);
      case 'return_refunded':
        await this.mail.later('order.return_approved', to, { ...base, amount: formatRub(money) });
        if (!e.bySupport) return;
        return supplier('return', `Поддержка вернула деньги по заказу № ${number}`, `Покупателю возвращено ${formatRub(money)}. Стоимость вещей удержим из ваших выплат, сумма — в разделе «Выплаты».${r?.method === 'keep' ? ' Вещь остаётся у покупателя.' : ''}`);
      case 'return_rejected': {
        const back = !gone ? '' : r?.receivedAt ? ' Вещь вернётся к вам: поставщик свяжется с вами и договорится об отправке.' : ' Когда вещь дойдёт до поставщика, он отправит её вам обратно.';
        const next = e.bySupport ? 'Это решение поддержки. Если появились новые факты, ответьте на это письмо.' : 'Если вы не согласны, нажмите в заказе «Оспорить отказ» или ответьте на это письмо — разберёмся.';
        await this.mail.later('order.return_rejected', to, { ...base, reason: r?.rejectReason ?? e.note ?? '', next: next + back });
        if (!e.bySupport) return;
        return supplier('return', `Поддержка отказала в возврате по заказу № ${number}`, `Причина: ${r?.rejectReason ?? e.note ?? ''}. ${!gone ? 'Делать ничего не нужно.' : `${r?.receivedAt ? 'Верните вещь покупателю' : 'Вещь уже в пути к вам: когда придёт, отправьте её обратно покупателю'}. Свяжитесь с ним, контакты в заказе.`}`);
      }
      case 'return_reopened':
      case 'refund_refused':
        return this.mail.later('order.return_delayed', to, base);
      case 'refund_manual': {
        const refund = s.refunds.find((x) => (x.request as { eventId?: string } | null)?.eventId === e.id);
        if (!refund) return;
        // В возврате отказали, а вещь уже у поставщика или едет к нему: раньше мы просили отправить её обратно
        const held = Boolean(e.return?.sentAt || e.return?.receivedAt);
        await this.mail.later('order.refund_sent', to, { ...base, amount: formatRub(refund.amount) });
        // Доставку поставщик не получал: возврат одной доставки его не касается
        if (refund.goodsAmount > 0) await supplier('return', `Поддержка вернула деньги по заказу № ${number}`, `Покупателю возвращено ${formatRub(refund.amount)}. Стоимость вещей удержим из ваших выплат, сумма — в разделе «Выплаты».${held ? ' Вещь, в возврате которой отказали, обратно покупателю не отправляйте.' : ''}`);
        return;
      }
      case 'return_disputed':
        await this.mail.later('order.return_disputed', to, { ...base, reason: r?.disputeReason ?? e.note ?? '' });
        await supplier('return', `Возврат по заказу № ${number} решает поддержка`, `${r?.disputeReason ?? e.note ?? ''}. Если есть что добавить, напишите в поддержку.`);
        return support(`Возврат по заказу ${number} ждёт вашего решения`, `${r?.disputeReason ?? e.note ?? ''}${r ? `\n${RETURN_KIND_LABEL[r.kind]}: ${r.reason}. К возврату ${formatRub(money)}, ${deadline ? `по закону не позже ${deadline}` : 'законный срок уже прошёл'}.` : ''}`);
      case 'return_cancelled':
        return supplier('return', `Покупатель отменил возврат по заказу № ${number}`, 'Делать ничего не нужно.');
    }
  }
}
