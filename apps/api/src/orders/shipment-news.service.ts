import { Injectable, Logger } from '@nestjs/common';
import { RETURN_ANSWER_DAYS, RETURN_KIND_LABEL, UNDELIVERED_SHIPMENT, formatRub, plural, type NotifyEvent, type StaffEvent } from '@aesculap/shared';
import { AlertService } from '../common/alert.service';
import { MAIL_TEMPLATES } from '../common/mail-templates';
import { MailTemplatesService } from '../common/mail-templates.service';
import { PrismaService } from '../common/prisma.service';
import { config } from '../config';
import { NotificationsService } from '../notifications/notifications.service';
import { NEWS, buyerLetter, letterTopic, newsFacts, stillTrue, type Letter, type News } from './buyer-letters';
import { APPEALED } from './return-view';

const MIN = 60_000;
const DAY = 86_400_000;

/** О каких событиях отправления узнают покупатель, поставщик или поддержка. Остальные только в истории заказа */
const ANNOUNCED = [
  'cancelled', 'rejected', 'handed_over', 'in_transit', 'ready_for_pickup', 'delivered', 'delivered_partial', 'delivered_anyway', 'returning', 'returned', 'lost',
  'return_requested', 'return_accepted', 'return_sent', 'return_refunded', 'return_rejected', 'return_disputed', 'return_cancelled', 'return_reopened', 'refund_manual', 'refund_refused', 'recipient_changed',
] as const;
type Announced = (typeof ANNOUNCED)[number];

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

  /**
   * Письма покупателю, которые можно отправить ещё раз: о посылке и о каждой заявке на возврат — последнее, и только пока
   * оно правда. О событии, про которое ещё не сказали, письма здесь нет: его отправит sweep.
   */
  async letters(orderId: string): Promise<({ id: string; no: number; title: string; at: Date } & Letter)[]> {
    const events = await this.prisma.shipmentEvent.findMany({ where: { shipment: { orderId }, status: { in: [...ANNOUNCED] }, notifiedAt: { not: null } }, orderBy: { at: 'asc' }, include: NEWS });
    const last = new Map<string, { id: string; no: number; title: string; at: Date } & Letter>();
    for (const e of events) {
      const l = stillTrue(e) ? buyerLetter(e) : null;
      if (l) last.set(letterTopic(e), { id: e.id, no: e.shipment.no, title: MAIL_TEMPLATES[l.key].title, at: e.notifiedAt!, ...l });
    }
    return [...last.values()];
  }

  private async one(id: string) {
    const e = await this.prisma.shipmentEvent.findUnique({ where: { id }, include: NEWS });
    if (!e || e.notifiedAt) return;
    if ((ANNOUNCED as readonly string[]).includes(e.status)) await this.tell(e, e.status as Announced);
    await this.prisma.shipmentEvent.update({ where: { id }, data: { notifiedAt: new Date() } });
  }

  private async tell(e: News, status: Announced): Promise<unknown> {
    const { s, r, number, closed, paidBack, gone, deadline, money, partly, part, before, refund } = newsFacts(e);
    const supplier = (event: NotifyEvent, title: string, body: string) => this.notifications.notify(s.supplierId, event, { title, body, link: `/supplier/orders/${s.id}` });
    const support = (subject: string, text: string, event: StaffEvent = 'order_problem') => this.alerts.send(subject, text, { event, link: `/admin/orders/${s.order.number}` });
    const payBy = deadline ? `верните деньги до ${deadline}` : 'сразу верните деньги: законный срок уже прошёл';
    /** Деньги вернули за всё, а посылка едет к покупателю: не зовём её забирать, остановить может только поддержка */
    const stop = (where: string) => support(`Деньги возвращены, а посылка ${where}: заказ ${number}`, 'Покупателю вернули деньги за всё отправление. Оформите возврат посылки отправителю в личном кабинете СДЭК.');

    const l = buyerLetter(e);
    if (l) await this.mail.later(l.key, s.order.recipientEmail, l.vars);

    switch (status) {
      case 'cancelled':
      case 'rejected': {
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
        return paidBack ? stop('уехала к покупателю') : undefined;
      case 'in_transit':
        // СДЭК отозвал невручение. Об обычной приёмке поддержка уже знает от «передан»
        return paidBack && UNDELIVERED_SHIPMENT.includes(before) ? stop('снова едет к покупателю') : undefined;
      case 'ready_for_pickup':
        return paidBack ? stop('ждёт покупателя в пункте') : undefined;
      case 'delivered':
        // Деньги вернули, пока посылка ехала или числилась невручённой, а она дошла
        if (!paidBack) return;
      // falls through
      case 'delivered_anyway':
        return support(`Вручена посылка, за которую вернули деньги: заказ ${number}`, `Деньги покупателю возвращены, а СДЭК вручил ${partly ? 'часть посылки, остальное едет обратно к поставщику' : 'посылку'}. Свяжитесь с покупателем: ${partly ? 'вручённые вещи' : 'вещи'} нужно вернуть поставщику или оплатить.`);
      case 'delivered_partial':
        await supplier('order_problem', `Вручена часть заказа № ${number}`, 'Остальное едет обратно к вам. Когда посылка вернётся, проверьте вещи и поправьте остаток.');
        // Деньги вернули за всё ещё раньше: об этом только что сказал сигнал о вручении
        if (paidBack) return;
        return support(`Вручена часть заказа ${number}`, 'Покупатель забрал не все вещи, остальные едут обратно к поставщику. Уточните, какие, и верните за них деньги в карточке заказа. Пока вы этого не решите, заказ в списке «Требуют внимания».');
      case 'returning':
      case 'lost': {
        const lost = status === 'lost';
        const why = e.note ? ` (${e.note})` : '';
        await supplier('order_problem', lost ? `Посылка по заказу № ${number} утрачена в СДЭК` : `Заказ № ${number} не вручён, посылка едет обратно`, `${e.note ? `Причина: ${e.note}. ` : ''}${lost ? 'Поддержка уже знает и оформит претензию.' : 'Когда она вернётся, проверьте вещи и поправьте остаток.'}`);
        return support(`${lost ? 'Утрачена посылка' : 'Не вручён'}: заказ ${number}`, `${lost ? 'СДЭК потерял или утилизировал посылку' : 'Посылка едет обратно к поставщику'}${why}. ${paidBack || part ? `${part ? 'Это часть заказа, которую покупатель не забрал.' : 'Деньги покупателю уже возвращены.'}${lost ? ' Оформите претензию в СДЭК.' : ''}` : 'Свяжитесь с покупателем и верните деньги: заказ в списке «Требуют внимания», пока возврат не оформлен.'}`);
      }
      case 'returned':
        if (s.events.some((x) => x.status === 'lost')) await support(`Утраченная посылка нашлась: заказ ${number}`, 'СДЭК вернул её поставщику. Если оформили претензию, отзовите её.');
        return supplier('order_problem', closed ? `Посылка по отменённому заказу № ${number} вернулась` : `Невручённая посылка по заказу № ${number} вернулась`, 'Проверьте вещи и поправьте остаток, чтобы их снова можно было купить.');
      case 'recipient_changed': {
        // Одна правка — одно письмо, хотя событие есть у каждого отправления. Пишем владельцу аккаунта, а не получателю: его-то и могли подменить
        const first = await this.prisma.shipmentEvent.findFirstOrThrow({ where: { status, at: e.at, shipment: { orderId: s.orderId } }, orderBy: { shipment: { no: 'asc' } }, select: { id: true } });
        if (first.id === e.id && !s.order.user.deletedAt) await this.mail.later('order.recipient_changed', s.order.user.email, { 'order.number': s.order.number, what: e.note, orderUrl: `${config.webOrigin}/account/orders/${s.order.number}` });
        // Накладную с прежними данными могли уже распечатать. Email на ней нет
        if (!s.cdekUuid || e.note === 'email') return;
        return supplier('order_problem', `Данные получателя по заказу № ${number} изменены`, `Поддержка изменила: ${e.note}. Распечатайте накладную и этикетку заново: на прежних старые данные.`);
      }
      case 'return_requested':
        if (!r) return;
        await supplier('return', `Заявка на возврат по заказу № ${number}`, `${RETURN_KIND_LABEL[r.kind]}: ${r.reason}. К возврату ${formatRub(money)}. Ответьте в течение 3 дней, иначе решит поддержка.`);
        // Кабинет закрыт, отвечать некому: через минуту заявка перейдёт к поддержке, и письмо будет уже об этом
        if (s.supplier.status === 'blocked') return;
        return support(
          `Новая заявка на возврат: заказ ${number}`,
          `${RETURN_KIND_LABEL[r.kind]}. К возврату ${formatRub(money)}. Сейчас делать ничего не нужно: сначала отвечает поставщик. Если он промолчит ${RETURN_ANSWER_DAYS} ${plural(RETURN_ANSWER_DAYS, 'день', 'дня', 'дней')}, решать будете вы — придёт отдельное письмо.`,
          'return_new',
        );
      case 'return_accepted':
        if (!r || !e.bySupport) return;
        return supplier(
          'return',
          `Поддержка согласовала возврат по заказу № ${number}`,
          r.method === 'pickup' ? `Заберите вещь у покупателя: свяжитесь с ним, контакты в заказе. Когда получите её, отметьте это в заказе и ${payBy}.` : `Покупатель отправит вещь ${r.method === 'post' ? 'Почтой России' : 'через СДЭК'} на адрес: ${r.address}. Когда получите её, отметьте это в заказе и ${payBy}.`,
        );
      case 'return_sent':
        return supplier('return', r?.method === 'pickup' ? `Покупатель отдал вещь курьеру по заказу № ${number}` : `Покупатель отправил вещь по заказу № ${number}`, `${r?.trackNo ? `Трек-номер: ${r.trackNo}. ` : ''}Когда получите её, отметьте это в заказе и ${payBy}.`);
      case 'return_refunded':
        if (!e.bySupport) return;
        return supplier('return', `Поддержка вернула деньги по заказу № ${number}`, `Покупателю возвращено ${formatRub(money)}. Стоимость вещей удержим из ваших выплат, сумма — в разделе «Выплаты».${r?.method === 'keep' ? ' Вещь остаётся у покупателя.' : ''}`);
      case 'return_rejected':
        if (!e.bySupport) return;
        // Кабинет закрыт, и уведомлений заблокированный не получает: вернуть вещь его попросит только человек
        if (gone && s.supplier.status === 'blocked') {
          return support(`Верните вещь покупателю: заказ ${number}`, `В возврате отказано, вещь ${r?.receivedAt ? 'у поставщика' : 'едет к поставщику'}, а он заблокирован и об отказе не узнает. Договоритесь с ним об отправке вещи покупателю: ${s.supplier.legalName}${s.supplier.contactPhone ? `, ${s.supplier.contactPhone}` : ''}.`);
        }
        return supplier('return', `Поддержка отказала в возврате по заказу № ${number}`, `Причина: ${r?.rejectReason ?? e.note ?? ''}. ${!gone ? 'Делать ничего не нужно.' : `${r?.receivedAt ? 'Верните вещь покупателю' : 'Вещь уже в пути к вам: когда придёт, отправьте её обратно покупателю'}. Свяжитесь с ним, контакты в заказе.`}`);
      case 'refund_manual': {
        // Доставку поставщик не получал: возврат одной доставки его не касается
        if (!refund || refund.goodsAmount <= 0) return;
        // В возврате отказали, а вещь уже у поставщика или едет к нему: раньше мы просили отправить её обратно
        const held = Boolean(e.return?.sentAt || e.return?.receivedAt);
        return supplier('return', `Поддержка вернула деньги по заказу № ${number}`, `Покупателю возвращено ${formatRub(refund.amount)}. Стоимость вещей удержим из ваших выплат, сумма — в разделе «Выплаты».${held ? ' Вещь, в возврате которой отказали, обратно покупателю не отправляйте.' : ''}`);
      }
      case 'return_disputed': {
        await supplier('return', `Возврат по заказу № ${number} решает поддержка`, `${r?.disputeReason ?? e.note ?? ''}. Если есть что добавить, напишите в поддержку.`);
        const why = r?.disputeReason ?? e.note ?? '';
        return support(
          `Возврат по заказу ${number} ждёт вашего решения`,
          `${why.startsWith(APPEALED) ? `${APPEALED} — его слова в карточке заказа` : why}.${r ? `\n${RETURN_KIND_LABEL[r.kind]}. К возврату ${formatRub(money)}, ${deadline ? `по закону не позже ${deadline}` : 'законный срок уже прошёл'}.` : ''}`,
          'return_dispute',
        );
      }
      case 'return_cancelled':
        return supplier('return', `Покупатель отменил возврат по заказу № ${number}`, 'Делать ничего не нужно.');
    }
  }
}
