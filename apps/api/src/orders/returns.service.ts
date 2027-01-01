import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OPEN_RETURN, RETURN_ANSWER_DAYS, RETURN_KIND_LABEL, RETURN_METHOD_LABEL, dateRu, formatRub, plural, returnUntil, sellerFault, type ReturnApproveInput, type ReturnRequestInput } from '@aesculap/shared';
import type { Prisma, ReturnStatus, User } from '@prisma/client';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { OrdersService } from './orders.service';
import { OWN_REFUNDS, RefundsService, deliveryReturned } from './refunds.service';
import { OF_BLOCKED, OPEN_RETURNS, RECEIVABLE, moneyLate, returnLines, returnMoney, returnTerms, paidApart, stillOwed } from './return-view';
import { ShipmentNewsService } from './shipment-news.service';

const DAY = 86_400_000;
/** Кто решает: поставщик — только по своим отправлениям, без supplierId — поддержка */
export type ReturnSide = { supplierId?: string; actor: User };

const FULL = { shipment: { include: { items: true, supplier: true, order: true } } } satisfies Prisma.ReturnRequestInclude;
type Full = Prisma.ReturnRequestGetPayload<{ include: typeof FULL }>;
/** Запись в журнал — в той же транзакции, что и шаг заявки */
type Logged = { action: string; data?: Prisma.InputJsonObject };

/**
 * Возврат вещи по шагам: заявка → согласие с адресом → отправлена → получена → деньги. Поставщик не ответил за три дня или заблокирован,
 * покупатель не согласен с отказом или подходит законный срок возврата денег — решает поддержка.
 */
@Injectable()
export class ReturnsService {
  private readonly logger = new Logger('Returns');

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly refunds: RefundsService,
    private readonly news: ShipmentNewsService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  // ─── покупатель ──────────────────────────────────────────────────────

  async request(user: User, number: string, shipmentNo: number, input: ReturnRequestInput) {
    const s = await this.prisma.shipment.findFirst({ where: { no: shipmentNo, order: { number, userId: user.id } }, include: { items: true, refunds: { where: OWN_REFUNDS } } });
    if (!s) throw new NotFoundException({ message: 'Заказ не найден' });
    if (s.status !== 'delivered' || !s.deliveredAt) throw new BadRequestException({ message: 'Возврат оформляется после получения' });
    const until = returnUntil(s.deliveredAt, input.kind);
    if (new Date() > until) {
      throw new BadRequestException({
        message: sellerFault(input.kind) ? `Срок претензий по этому заказу истёк ${dateRu(until, {})}` : `Вернуть вещь, которая не подошла, можно было до ${dateRu(until, {})}. Если в ней брак или прислали не то, выберите эту причину.`,
      });
    }
    let amount = 0;
    for (const r of input.items) {
      const item = s.items.find((i) => i.id === r.itemId);
      if (!item || r.qty > item.qty - item.returnedQty) throw new BadRequestException({ message: 'Неверное количество для возврата' });
      amount += item.price * r.qty;
    }
    const withDelivery = sellerFault(input.kind) && !deliveryReturned(s.refunds);
    // Одна открытая заявка на отправление гарантируется уникальным индексом (гонка двух запросов)
    const event = await this.prisma
      .$transaction(async (tx) => {
        const { id } = await tx.returnRequest.create({ data: { shipmentId: s.id, userId: user.id, items: input.items, kind: input.kind, reason: input.reason, amount, withDelivery } });
        return tx.shipmentEvent.create({ data: { shipmentId: s.id, returnId: id, status: 'return_requested', note: `${RETURN_KIND_LABEL[input.kind]}, запрошен возврат на ${formatRub(returnMoney({ amount, withDelivery }, s))}` } });
      })
      .catch(oneOpen);
    await this.news.announce(event.id);
    return this.orders.view(user, number);
  }

  async cancel(user: User, number: string, id: string) {
    await this.own(user, number, id);
    await this.step(id, { status: { in: ['requested', 'approved', 'disputed'] }, sentAt: null, receivedAt: null }, { status: 'cancelled', decidedAt: new Date() }, 'return_cancelled', 'Покупатель отменил возврат');
    return this.orders.view(user, number);
  }

  async sent(user: User, number: string, id: string, trackNo: string) {
    const { method } = await this.own(user, number, id);
    const what = method === 'pickup' ? 'Покупатель отдал вещь курьеру поставщика' : 'Покупатель отправил вещь';
    await this.step(id, { status: 'approved' }, { status: 'sent', sentAt: new Date(), ...(trackNo ? { trackNo } : {}) }, 'return_sent', `${what}${trackNo ? `, трек-номер ${trackNo}` : ''}`);
    return this.orders.view(user, number);
  }

  /** Не согласен с отказом поставщика. Решение поддержки окончательное: отметка о споре при её отказе остаётся */
  async appeal(user: User, number: string, id: string, reason: string) {
    const rr = await this.own(user, number, id);
    if (!stillOwed(rr, rr.shipment.items) || paidApart(rr, rr.shipment)) throw new ConflictException({ message: 'Деньги за эти вещи уже возвращаются — спорить не о чем' });
    const why = `Покупатель не согласен с отказом: ${reason}`;
    await this.step(id, { status: 'rejected', disputedAt: null }, { status: 'disputed', disputedAt: new Date(), disputeReason: why, decidedAt: null }, 'return_disputed', why).catch(oneOpen);
    return this.orders.view(user, number);
  }

  private async own(user: User, number: string, id: string) {
    const rr = await this.prisma.returnRequest.findFirst({ where: { id, shipment: { order: { number, userId: user.id } } }, include: { shipment: { select: { items: true, events: true } } } });
    if (!rr) throw new NotFoundException({ message: 'Заявка на возврат не найдена' });
    return rr;
  }

  // ─── поставщик и поддержка ───────────────────────────────────────────

  /** Согласие: как и куда отправить вещь. «Отправлять не нужно» — деньги сразу */
  async approve(by: ReturnSide, id: string, input: ReturnApproveInput) {
    const rr = await this.load(by, id);
    const from: ReturnStatus[] = by.supplierId ? ['requested'] : ['requested', 'disputed'];
    const how = { method: input.method, address: ['cdek', 'post'].includes(input.method) ? input.address : null, note: input.note || null, approvedAt: new Date() };
    const log = { action: 'return.approve', data: { ...input } };
    if (input.method === 'keep') await this.payBack(by, rr, from, log, undefined, how);
    else {
      if (rr.sentAt || rr.receivedAt) throw new ConflictException({ message: 'Вещи у покупателя уже нет: верните деньги или откажите' });
      await this.step(id, { status: { in: from }, sentAt: null, receivedAt: null }, { ...how, status: 'approved' }, 'return_accepted', `Возврат согласован. ${RETURN_METHOD_LABEL[input.method]}${how.address ? `: ${how.address}` : ''}`, by, log);
    }
    return rr.shipment;
  }

  async reject(by: ReturnSide, id: string, reason: string) {
    const rr = await this.load(by, id);
    // Отказ поставщика — новое решение, даже если о заявке уже спорили: оспорить его покупатель может снова
    const disputedAt = by.supplierId ? null : (rr.disputedAt ?? new Date());
    await this.step(id, { status: { in: by.supplierId ? ['requested', 'received'] : OPEN_RETURNS } }, { status: 'rejected', rejectReason: reason, decidedAt: new Date(), disputedAt }, 'return_rejected', by.supplierId ? reason : `Решение поддержки: ${reason}`, by, { action: 'return.reject', data: { reason } });
    return rr.shipment;
  }

  async received(by: ReturnSide, id: string) {
    const rr = await this.load(by, id);
    await this.step(id, RECEIVABLE, { status: 'received', receivedAt: new Date() }, 'return_received', 'Поставщик получил вещь', by, { action: 'return.received' });
    return rr.shipment;
  }

  /** Деньги. Поставщик — когда вещь у него или когда согласился в споре, поддержка — на любом шаге */
  async refund(by: ReturnSide, id: string, withDelivery?: boolean) {
    const rr = await this.load(by, id);
    await this.payBack(by, rr, by.supplierId ? ['received', 'disputed'] : OPEN_RETURNS, { action: 'return.refund' }, by.supplierId ? undefined : withDelivery);
    return rr.shipment;
  }

  private async load(by: ReturnSide, id: string): Promise<Full> {
    const rr = await this.prisma.returnRequest.findFirst({ where: { id, ...(by.supplierId ? { shipment: { supplierId: by.supplierId } } : {}) }, include: FULL });
    if (!rr) throw new NotFoundException({ message: 'Заявка на возврат не найдена' });
    return rr;
  }

  /** Один шаг заявки: прежний статус — в условии, поэтому два решения сразу не пройдут */
  private async step(id: string, from: Prisma.ReturnRequestWhereInput, data: Prisma.ReturnRequestUncheckedUpdateManyInput, event: string, note: string, by?: ReturnSide, log?: Logged) {
    const eventId = await this.prisma.$transaction(async (tx) => {
      const r = await tx.returnRequest.updateMany({ where: { AND: [{ id }, from] }, data });
      if (!r.count) throw new ConflictException({ message: 'Заявка уже рассмотрена или изменилась — обновите страницу' });
      const { shipmentId, shipment } = await tx.returnRequest.findUniqueOrThrow({ where: { id }, select: { shipmentId: true, shipment: { select: { order: { select: { number: true } } } } } });
      // Пока заявка была отклонена, доставку могли вернуть отдельно: поддержка должна увидеть верную сумму
      if (data.status === 'disputed') await this.refunds.syncOpenReturn(tx, shipmentId);
      if (by && log) await this.audit.record(tx, by.actor.id, log.action, 'return', id, { number: shipment.order.number, ...log.data });
      return (await tx.shipmentEvent.create({ data: { shipmentId, returnId: id, status: event, note, bySupport: Boolean(by && !by.supplierId) } })).id;
    });
    await this.news.announce(eventId);
  }

  /** Решение, количество к возврату и сам возврат — вместе: повторное решение и превышение купленного невозможны */
  private async payBack(by: ReturnSide, rr: Full, from: ReturnStatus[], log: Logged, delivery?: boolean, extra: Prisma.ReturnRequestUncheckedUpdateManyInput = {}) {
    const s = rr.shipment;
    const lines = returnLines(rr).map((x) => ({ item: s.items.find((i) => i.id === x.itemId)!, qty: x.qty }));
    if (lines.some((l) => !l.item) || new Set(lines.map((l) => l.item.id)).size !== lines.length) throw new BadRequestException({ message: 'Заявка на возврат повреждена' });
    const { refundId, eventId } = await this.prisma.$transaction(async (tx) => {
      await this.refunds.lockOrder(tx, s.orderId);
      const now = await tx.returnRequest.findUniqueOrThrow({ where: { id: rr.id } });
      if (!from.includes(now.status)) throw new ConflictException({ message: 'Заявка уже рассмотрена или изменилась — обновите страницу' });
      if (await tx.shipment.count({ where: { id: s.id, status: { in: ['cancelled', 'rejected'] } } })) throw new ConflictException({ message: 'Отправление отменено, деньги по нему уже возвращаются' });
      const already = deliveryReturned(await tx.refund.findMany({ where: { shipmentId: s.id, ...OWN_REFUNDS } }));
      if (delivery && already) throw new BadRequestException({ message: 'Доставка по этому отправлению уже возвращена' });
      const withDelivery = (delivery ?? sellerFault(rr.kind)) && !already;
      const { amount } = returnTerms(rr, s.items, already);
      // Замок заказа отмену заявки покупателем не держит, поэтому прежний статус — в условии и здесь
      const u = await tx.returnRequest.updateMany({ where: { id: rr.id, status: now.status }, data: { ...extra, status: 'refunded', decidedAt: new Date(), amount, withDelivery } });
      if (!u.count) throw new ConflictException({ message: 'Заявка уже рассмотрена или изменилась — обновите страницу' });
      for (const l of lines) {
        const n = await tx.$executeRaw`UPDATE shipment_items SET "returnedQty" = "returnedQty" + ${l.qty} WHERE id = ${l.item.id}::uuid AND "returnedQty" + ${l.qty} <= qty`;
        if (n === 0) throw new BadRequestException({ message: `«${l.item.title}»: к возврату больше, чем куплено` });
      }
      // Вместе с решением: сбой до ответа платёжки не оставит покупателя без письма. При её отказе событие исчезнет
      const event = await tx.shipmentEvent.create({ data: { shipmentId: s.id, returnId: rr.id, status: 'return_refunded', note: 'Деньги за возврат отправлены', bySupport: !by.supplierId } });
      const { id } = await this.refunds.plan(tx, { ...this.orders.refundPlan(s, lines, withDelivery, `Возврат: ${rr.reason}`, `return:${rr.id}`), returnFrom: now.status, eventId: event.id });
      await this.audit.record(tx, by.actor.id, log.action, 'return', rr.id, { number: s.order.number, ...log.data, amount, withDelivery });
      return { refundId: id, eventId: event.id };
    });
    const res = await this.refunds.send(refundId);
    // Отказ платёжки уже вернул заявку и количество как было — деньги можно вернуть снова
    if (res.result === 'refused') {
      await this.audit.log(by.actor.id, 'return.refund.refused', 'return', rr.id, { number: s.order.number, reason: res.reason });
      throw new BadGatewayException({ message: 'Платёжный сервис отклонил возврат. Заявка осталась открытой: повторите позже — поддержка уже знает.' });
    }
    await this.news.announce(eventId);
  }

  // ─── сроки ───────────────────────────────────────────────────────────

  /** Раз в минуту: через сутки напомнить поставщику, через трое — передать поддержке; ей же — всё, где подходит срок денег */
  async sweep(now = new Date()) {
    const ago = (days: number) => new Date(now.getTime() - days * DAY);
    const quiet = await this.prisma.returnRequest.findMany({ where: { status: 'requested', remindedAt: null, createdAt: { lt: ago(1), gte: ago(RETURN_ANSWER_DAYS) } }, include: FULL, take: 100 });
    for (const rr of quiet) {
      // Отметка после напоминания: сбой между ними его повторит, а не потеряет
      await this.notifications.notify(rr.shipment.supplierId, 'return', {
        title: `Покупатель ждёт ответа по возврату, заказ № ${rr.shipment.order.number}-${rr.shipment.no}`,
        body: `Заявка от ${dateRu(rr.createdAt, {})}. Если не ответить за ${RETURN_ANSWER_DAYS} ${plural(RETURN_ANSWER_DAYS, 'день', 'дня', 'дней')}, решит поддержка.`,
        link: `/supplier/orders/${rr.shipmentId}`,
      });
      await this.prisma.returnRequest.updateMany({ where: { id: rr.id }, data: { remindedAt: now } });
    }
    // После последнего шага даём время на следующий: сутки, а если поддержка уже решала — три дня. Срок денег она тем временем видит в «Проблемных»
    const rested = (days: number): Prisma.ReturnRequestWhereInput => {
      const at = { lt: ago(days) };
      return { OR: [{ status: 'approved', approvedAt: at }, { status: 'sent', sentAt: at }, { status: 'received', receivedAt: at }] };
    };
    const late = await this.prisma.returnRequest.findMany({
      where: { OR: [{ status: 'requested', OR: [{ createdAt: { lt: ago(RETURN_ANSWER_DAYS) } }, { shipment: OF_BLOCKED }] }, { AND: [moneyLate(now), { OR: [{ disputedAt: null, ...rested(1) }, rested(RETURN_ANSWER_DAYS)] }] }] },
      select: { id: true, status: true, shipment: { select: { supplier: { select: { status: true } } } } },
      take: 100,
    });
    const WHY: Partial<Record<ReturnStatus, string>> = {
      requested: `Поставщик не ответил за ${RETURN_ANSWER_DAYS} дня`,
      approved: 'Курьер поставщика не забрал вещь, а срок возврата денег подходит',
      sent: 'Вещь ещё не у поставщика, а срок возврата денег подходит',
      received: 'Вещь у поставщика, а деньги ещё не возвращены',
    };
    // Деньги уже согласились вернуть, но платёжка отказала, и заявка снова открыта: «не ответил» было бы неправдой
    const refused = await this.prisma.refund.findMany({ where: { status: 'canceled', idempotenceKey: { in: late.map((rr) => `return:${rr.id}`) } }, select: { idempotenceKey: true } });
    for (const rr of late) {
      const agreed = rr.status === 'requested' && refused.some((x) => x.idempotenceKey === `return:${rr.id}`);
      const closed = rr.status === 'requested' && rr.shipment.supplier.status === 'blocked';
      const why = agreed ? 'Возврат денег согласован, но платёжный сервис его отклонил' : closed ? 'Кабинет поставщика закрыт' : WHY[rr.status]!;
      await this.step(rr.id, { status: rr.status }, { status: 'disputed', disputedAt: now, disputeReason: why }, 'return_disputed', why).catch((e: Error) => this.logger.warn(`возврат ${rr.id}: ${e.message}`));
    }
    return { reminded: quiet.length, toSupport: late.length };
  }
}

function oneOpen(e: { code?: string }): never {
  if (e?.code === 'P2002') throw new ConflictException({ message: 'По этому отправлению уже есть открытая заявка на возврат' });
  throw e;
}
