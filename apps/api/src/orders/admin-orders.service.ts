import { BadGatewayException, BadRequestException, ConflictException, Injectable, NotFoundException, OnApplicationBootstrap } from '@nestjs/common';
import { formatRub } from '@aesculap/shared';
import { Prisma, type User } from '@prisma/client';
import { AlertService } from '../common/alert.service';
import { AuditService } from '../common/audit.service';
import { JobsService } from '../common/jobs.service';
import { PrismaService } from '../common/prisma.service';
import { StorageService } from '../common/storage.service';
import { ExternalUnavailable, OUTAGE_STREAK } from '../common/external';
import { OrderSupportService } from './order-support.service';
import { OrdersService } from './orders.service';
import { OPEN_RETURNS, partialOpen, problemOf, problemWhere, returnLines, returnView } from './return-view';
import { ShipmentNewsService } from './shipment-news.service';
import { entranceLine } from './shipping.service';
import { HELD, OWN_REFUNDS, RefundsService, deliveryReturned, refundLines } from './refunds.service';

const DAY = 86400000;

/** Состав возврата одной строкой — сравнить повторно присланную форму с принятой */
const composition = (lines: { itemId: string; qty: number }[]) => lines.map((l) => `${l.itemId}:${l.qty}`).sort().join();

/** Поля адреса для формы правки — только свои, а не всё, что лежит в записи */
const placeOf = (json: Prisma.JsonValue) => {
  const a = (json ?? {}) as Record<string, string | undefined>;
  return { street: a.street ?? '', flat: a.flat ?? '', entrance: a.entrance ?? '', floor: a.floor ?? '', intercom: a.intercom ?? '', comment: a.comment ?? '' };
};

/** Заказы и платежи в админке (ТЗ §8): поиск, статусы, ручная отмена и возврат, сверка с ЮKassa. */
@Injectable()
export class AdminOrdersService implements OnApplicationBootstrap {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly alerts: AlertService,
    private readonly jobs: JobsService,
    private readonly refunds: RefundsService,
    private readonly news: ShipmentNewsService,
    private readonly support: OrderSupportService,
  ) {}

  /** Ежедневная сверка за двое суток: расхождения — алертом дежурному (ТЗ §10: «ежедневная сверка») */
  async onApplicationBootstrap() {
    this.jobs.register('payments.reconcile', async () => {
      const r = await this.reconcile(new Date(Date.now() - 2 * DAY), new Date());
      if (r.mismatches.length) {
        await this.alerts.send(`Сверка платежей: ${r.mismatches.length} расхождений`, r.mismatches.map((m) => `${m.number}: ${m.problem}`).join('\n'));
      }
    });
    await this.jobs.repeat('payments.reconcile', DAY);
  }

  async search(q: { q?: string; status?: string; supplier?: string }) {
    const term = q.q?.trim();
    const where: Prisma.OrderWhereInput = {};
    if (q.status === 'pending_payment' || q.status === 'paid' || q.status === 'cancelled') where.status = q.status;
    // Вместе: «проблемы поставщика» — это проблема у его отправления, а не у соседнего в том же заказе
    if (q.status === 'problem' || q.supplier) where.shipments = { some: { ...(q.supplier ? { supplierId: q.supplier } : {}), ...(q.status === 'problem' ? problemWhere(this.prisma) : {}) } };
    if (term) {
      const digits = term.replace(/\D/g, '');
      where.AND = [
        {
          OR: [
            { number: { contains: term.split('-')[0] } },
            { recipientEmail: { contains: term, mode: 'insensitive' } },
            { recipientName: { contains: term, mode: 'insensitive' } },
            { user: { email: { contains: term, mode: 'insensitive' } } },
            ...(digits.length >= 4 ? [{ recipientPhone: { contains: digits.slice(-10) } }] : []),
            { shipments: { some: { trackNo: term } } },
          ],
        },
      ];
    }
    const rows = await this.prisma.order.findMany({ where, include: { shipments: { orderBy: { no: 'asc' }, include: { supplier: true, items: { select: { qty: true, returnedQty: true } }, returns: true, events: { where: { status: 'delivered_partial' } } } }, user: true }, orderBy: { createdAt: 'desc' }, take: 100 });
    return rows.map((o) => ({
      number: o.number, createdAt: o.createdAt, status: o.status, paymentStatus: o.paymentStatus, total: o.total, customer: o.recipientName, email: o.user.email,
      shipments: o.shipments.map((s) => ({ no: s.no, status: s.status, supplierId: s.supplierId, supplier: s.supplier.legalName, problem: o.status === 'paid' ? problemOf(s) : null })),
    }));
  }

  private async load(number: string) {
    const o = await this.prisma.order.findUnique({
      where: { number },
      include: {
        user: true,
        refunds: { orderBy: { createdAt: 'asc' } },
        shipments: { orderBy: { no: 'asc' }, include: { supplier: true, items: true, events: { orderBy: { at: 'asc' } }, payouts: { orderBy: { createdAt: 'asc' } }, returns: { orderBy: { createdAt: 'desc' } } } },
      },
    });
    if (!o) throw new NotFoundException({ message: 'Заказ не найден' });
    return o;
  }

  async view(number: string) {
    const o = await this.load(number);
    const { editable, ...card } = await this.support.card(o);
    return {
      number: o.number, status: o.status, paymentStatus: o.paymentStatus, paymentId: o.paymentId, paymentMethod: o.paymentMethod, settlement: o.settlement, createdAt: o.createdAt, paidAt: o.paidAt,
      expiresAt: o.expiresAt, cancelReason: o.cancelReason, goodsTotal: o.goodsTotal, deliveryTotal: o.deliveryTotal, total: o.total,
      customer: { email: o.user.email, name: o.recipientName, phone: o.recipientPhone, recipientEmail: o.recipientEmail, deleted: Boolean(o.user.deletedAt) },
      ...card,
      refunds: o.refunds.map((r) => ({ id: r.id, amount: r.amount, reason: r.reason, status: r.status, providerRefundId: r.providerRefundId, lastError: r.lastError, nextAttemptAt: r.nextAttemptAt, createdAt: r.createdAt, held: r.status === 'pending' && r.lastError === HELD })),
      shipments: o.shipments.map((s) => ({
        no: s.no, supplierId: s.supplierId, supplier: s.supplier.legalName, supplierContact: { name: s.supplier.contactName, phone: s.supplier.contactPhone, status: s.supplier.status }, status: s.status, deliveryType: s.deliveryType, address: s.address, trackNo: s.trackNo, cdekUuid: s.cdekUuid,
        entrance: s.deliveryType === 'courier' ? entranceLine(s.addressJson as object) || null : null, comment: s.deliveryType === 'courier' ? ((s.addressJson as { comment?: string }).comment ?? null) : null,
        canEditAddress: editable.includes(s.no), cityCode: s.cityCode, pvzCode: s.pvzCode, place: s.deliveryType === 'courier' ? placeOf(s.addressJson) : null,
        shipBy: ['confirmed', 'packed'].includes(s.status) ? s.shipBy : null, handedOver: Boolean(s.handedOverAt), partialOpen: partialOpen(s), returnAddress: s.supplier.returnAddress || s.supplier.warehouseAddress || '',
        goodsTotal: s.goodsTotal, deliveryPrice: s.deliveryPrice, commission: s.commission,
        items: s.items.map((i) => ({ id: i.id, title: i.title, sku: i.sku, size: i.size, color: i.color, price: i.price, qty: i.qty, returnedQty: i.returnedQty, image: this.storage.publicUrl(i.imageKey) })),
        events: s.events.map((e) => ({ status: e.status, note: e.note, at: e.at })),
        payouts: s.payouts.map((p) => ({ kind: p.kind, amountGoods: p.amountGoods, commission: p.commission, transferred: p.transferred, createdAt: p.createdAt })),
        returns: s.returns.map((r) => returnView(r, s)),
      })),
    };
  }

  /** Ручная отмена отправления поддержкой — с возвратом денег сплит-платежа */
  async cancel(number: string, no: number, { reason, handedOver }: { reason: string; handedOver?: boolean }, admin: User) {
    const o = await this.load(number);
    const s = o.shipments.find((x) => x.no === no);
    if (!s) throw new NotFoundException();
    await this.orders.cancelShipment(s.id, 'cancelled', `Отменено поддержкой: ${reason}`, { force: true, handedOver, also: (tx) => this.audit.record(tx, admin.id, 'order.cancel.admin', 'shipment', s.id, { number, reason }) });
    return this.view(number);
  }

  /**
   * Частичный возврат без заявки покупателя (брак, пересорт, компенсация доставки). requestId создаёт форма при
   * открытии: повторная отправка той же формы (нажали дважды, оборвалась связь) второй раз деньги не вернёт.
   */
  async refund(number: string, no: number, input: { requestId: string; items: { itemId: string; qty: number }[]; withDelivery: boolean; reason: string }, admin: User) {
    const o = await this.load(number);
    const s = o.shipments.find((x) => x.no === no);
    if (!s) throw new NotFoundException();
    if (!input.items.length && !input.withDelivery) throw new BadRequestException({ message: 'Выберите товары или доставку' });
    const lines = input.items.map((x) => ({ item: s.items.find((i) => i.id === x.itemId)!, qty: x.qty }));
    if (lines.some((l) => !l.item)) throw new BadRequestException({ message: 'Позиция не из этого отправления' });
    const plan = this.orders.refundPlan({ ...s, order: o }, lines, input.withDelivery, `Возврат поддержкой: ${input.reason}`, `manual:${input.requestId}`);
    if (plan.amount <= 0) throw new BadRequestException({ message: 'Возвращать нечего: сумма равна нулю' });

    const { id, eventId } = await this.prisma.$transaction(async (tx) => {
      await this.refunds.lockOrder(tx, o.id);
      const same = await tx.refund.findUnique({ where: { idempotenceKey: plan.key } });
      if (same && same.status !== 'canceled') {
        if (same.shipmentId !== s.id || same.amount !== plan.amount || composition(refundLines(same)) !== composition(plan.lines ?? [])) throw new ConflictException({ message: 'Предыдущий возврат из этой формы уже прошёл, он в блоке «Деньги». Если нужен ещё один — проверьте состав и нажмите кнопку снова.' });
        return { id: same.id, eventId: null };
      }
      const fresh = await tx.shipment.findUniqueOrThrow({ where: { id: s.id }, include: { order: true, refunds: { where: OWN_REFUNDS } } });
      if (fresh.order.status !== 'paid') throw new BadRequestException({ message: 'Возврат возможен только по оплаченному заказу' });
      if (fresh.refunds.some((r) => r.idempotenceKey === `cancel:${s.id}`)) throw new BadRequestException({ message: 'Отправление отменено, деньги по нему уже возвращаются' });
      // Доставка возвращается один раз: в прежнем возврате её доля — сумма сверх стоимости товаров
      if (input.withDelivery && deliveryReturned(fresh.refunds)) throw new BadRequestException({ message: 'Доставка по этому отправлению уже возвращена' });
      // Резервируем количество к возврату атомарно, как при возврате по заявке
      for (const l of lines) {
        const n = await tx.$executeRaw`UPDATE shipment_items SET "returnedQty" = "returnedQty" + ${l.qty} WHERE id = ${l.item.id}::uuid AND "returnedQty" + ${l.qty} <= qty`;
        if (n === 0) throw new BadRequestException({ message: `«${l.item.title}»: к возврату больше, чем осталось` });
      }
      const rr = await this.closeReturn(tx, s, plan.lines ?? [], plan.amount);
      // Вопрос о невручённой части закрывает только возврат вещей без заявки: одна доставка или брак вручённой вещи на него не отвечают
      const partial = lines.length > 0 && !rr && (await this.refunds.settlePartial(tx, s.id));
      const rejected = rr || partial ? undefined : await this.rejectedFor(tx, s.id, plan.lines ?? []);
      // Закрылась заявка покупателя — он узнает о деньгах письмом, как и от поставщика
      const event = await tx.shipmentEvent.create({ data: { shipmentId: s.id, returnId: rr?.returnId ?? rejected, status: rr ? 'return_refunded' : 'refund_manual', note: input.reason, bySupport: true } });
      const { id } = await this.refunds.plan(tx, { ...plan, ...rr, eventId: event.id, partial });
      await this.refunds.syncOpenReturn(tx, s.id);
      await this.audit.record(tx, admin.id, 'order.refund.admin', 'shipment', s.id, { number, amount: plan.amount, ...input });
      return { id, eventId: event.id };
    });
    const r = await this.send(id, number, admin);
    if (r.result === 'refused') throw new BadGatewayException({ message: `Возврат не прошёл. ${r.reason}` });
    await this.news.announce(eventId);
    return this.view(number);
  }

  /** Отправить возврат по решению сотрудника. Отказ платёжки — тоже в журнал: решение было, а деньги не ушли */
  private async send(id: string, number: string, admin: User, checked = false) {
    const r = await this.refunds.send(id, checked);
    if (r.result === 'refused') await this.audit.log(admin.id, 'order.refund.refused', 'refund', id, { number, reason: r.reason });
    return r;
  }

  /** Отклонённая заявка, за вещи из которой поддержка теперь возвращает деньги: спорить о ней и отправлять вещь обратно уже не нужно */
  private async rejectedFor(tx: Prisma.TransactionClient, shipmentId: string, lines: { itemId: string; qty: number }[]) {
    const all = await tx.returnRequest.findMany({ where: { shipmentId, status: 'rejected', events: { none: { status: 'refund_manual' } } }, orderBy: { decidedAt: 'desc' } });
    return all.find((r) => returnLines(r).every((a) => lines.some((l) => l.itemId === a.itemId && l.qty >= a.qty)))?.id;
  }

  /**
   * Открытую заявку покупателя на эти же вещи закрывает возврат из админки: иначе поставщик одобрил бы её следом и деньги
   * ушли бы дважды. Возвращает заявку и её шаг — при отказе платёжки она откроется на нём же.
   */
  private async closeReturn(tx: Prisma.TransactionClient, s: { id: string; deliveryPrice: number }, lines: { itemId: string; qty: number }[], amount: number) {
    const open = await tx.returnRequest.findFirst({ where: { shipmentId: s.id, status: { in: OPEN_RETURNS } } });
    if (!open) return undefined;
    const asked = returnLines(open);
    if (!asked.some((a) => lines.some((l) => l.itemId === a.itemId))) return undefined;
    if (!asked.every((a) => lines.some((l) => l.itemId === a.itemId && l.qty >= a.qty))) {
      throw new ConflictException({ message: 'Покупатель подал заявку на возврат этих вещей. Верните здесь всё, что в заявке, — она закроется, или решите заявку кнопками в её блоке.' });
    }
    const u = await tx.returnRequest.updateMany({ where: { id: open.id, status: open.status }, data: { status: 'refunded', decidedAt: new Date(), amount, withDelivery: false } });
    if (!u.count) throw new ConflictException({ message: 'Заявка покупателя только что изменилась — обновите страницу' });
    return { returnId: open.id, returnFrom: open.status };
  }

  /** Вручена часть вещей, а возвращать за остальное нечего или деньги уже вернул поставщик: заказ уходит из «Проблемных» */
  async partialSettled(number: string, no: number, admin: User) {
    const s = (await this.load(number)).shipments.find((x) => x.no === no);
    if (!s) throw new NotFoundException();
    await this.prisma.$transaction(async (tx) => {
      await this.refunds.settlePartial(tx, s.id);
      await this.audit.record(tx, admin.id, 'order.partial.settled', 'shipment', s.id, { number });
    });
    return this.view(number);
  }

  /** «Повторить» у возврата, который ждёт платёжку: не дожидаясь срока следующей попытки */
  async retryRefund(number: string, id: string, admin: User) {
    const o = await this.load(number);
    const r = o.refunds.find((x) => x.id === id);
    if (!r) throw new NotFoundException();
    if (r.status !== 'pending') throw new BadRequestException({ message: 'Этот возврат уже завершён' });
    await this.audit.log(admin.id, 'order.refund.retry', 'refund', r.id, { number, amount: r.amount });
    await this.send(r.id, number, admin);
    return this.view(number);
  }

  /** Возврат остановлен: в кабинете платёжки есть возврат на другую сумму. Сотрудник решает, вернул ли он и эти деньги. */
  async resolveRefund(number: string, id: string, returned: boolean, admin: User) {
    const o = await this.load(number);
    const r = o.refunds.find((x) => x.id === id);
    if (!r) throw new NotFoundException();
    if (r.status !== 'pending' || r.lastError !== HELD) throw new ConflictException({ message: 'Состояние возврата изменилось — обновите страницу' });
    const data = { number, amount: r.amount };
    if (returned) await this.refunds.settledByHand(r.id, (tx) => this.audit.record(tx, admin.id, 'order.refund.settled', 'refund', r.id, data));
    else {
      await this.audit.log(admin.id, 'order.refund.send', 'refund', r.id, data);
      await this.send(r.id, number, admin, true);
    }
    return this.view(number);
  }

  /** Перечитать платёж в платёжке — если вебхук потерялся */
  async syncPayment(number: string, admin: User) {
    const o = await this.load(number);
    if (!o.paymentId) throw new BadRequestException({ message: 'У заказа нет платежа' });
    await this.orders.handlePayment(o.paymentId);
    await this.audit.log(admin.id, 'order.payment.sync', 'order', o.id, { number });
    return this.view(number);
  }

  /**
   * Сверка с платёжкой за период: статус, сумма и возвраты каждого платежа против заказа. Отменённые отправления без
   * возврата и застрявшие возвраты ищем за три месяца: они появляются позже самого заказа.
   */
  async reconcile(from: Date, to: Date) {
    const orders = await this.prisma.order.findMany({ where: { createdAt: { gte: from, lt: to }, paymentId: { not: null } }, include: { refunds: true }, take: 2000 });
    const mismatches: { number: string; problem: string }[] = [];
    let ok = 0;
    let checked = 0;
    let down = 0;
    for (const o of orders) {
      const st = await this.orders.payments.getPayment(o.paymentId!).then(
        (x) => ((down = 0), x),
        (e) => (e instanceof ExternalUnavailable ? (down++, 'down' as const) : ((down = 0), null)),
      );
      if (st === 'down') {
        mismatches.push({ number: o.number, problem: 'платёжка не ответила, платёж не сверен' });
        if (down < OUTAGE_STREAK) continue;
        mismatches.push({ number: '—', problem: `платёжка недоступна, сверка остановлена: проверено ${checked} из ${orders.length}` });
        break;
      }
      checked++;
      if (!st) {
        mismatches.push({ number: o.number, problem: 'платёж не найден в платёжке' });
        continue;
      }
      const returned = o.refunds.filter((r) => r.status === 'succeeded' && r.paymentId === o.paymentId).reduce((s, r) => s + r.amount, 0);
      if (st.status === 'succeeded' && o.status === 'pending_payment') mismatches.push({ number: o.number, problem: 'оплачен в платёжке, у нас «ждёт оплаты» — потерян вебхук' });
      else if (st.status === 'succeeded' && o.status === 'cancelled' && !o.refunds.some((r) => r.status !== 'canceled' && !(o.paidAt && r.idempotenceKey.startsWith('dup:')))) mismatches.push({ number: o.number, problem: 'оплачен, но заказ отменён без возврата' });
      else if (st.status !== 'succeeded' && o.status === 'paid') mismatches.push({ number: o.number, problem: `у нас «оплачен», в платёжке — ${st.status}` });
      else if (st.status === 'succeeded' && st.amount !== o.total) mismatches.push({ number: o.number, problem: `сумма: платёж ${formatRub(st.amount)}, заказ ${formatRub(o.total)}` });
      else if (st.refunded !== returned) mismatches.push({ number: o.number, problem: `возвращено: в платёжке ${formatRub(st.refunded)}, у нас ${formatRub(returned)}` });
      else ok++;
    }
    const since = new Date(to.getTime() - 90 * DAY);
    const unreturned = await this.prisma.shipment.findMany({
      where: { status: { in: ['cancelled', 'rejected'] }, paidAt: { gte: since }, order: { status: 'paid' }, refunds: { none: OWN_REFUNDS } },
      include: { order: { select: { number: true } } },
      take: 200,
    });
    for (const s of unreturned) mismatches.push({ number: s.order.number, problem: `отправление ${s.no} отменено без возврата денег` });
    const stuck = await this.prisma.refund.findMany({ where: { status: 'pending', createdAt: { gte: since, lt: new Date(Date.now() - 3600_000) } }, include: { order: { select: { number: true } } }, take: 200 });
    for (const r of stuck) mismatches.push({ number: r.order.number, problem: `возврат ${formatRub(r.amount)} не завершён${r.lastError ? `: ${r.lastError}` : ''}` });
    return { from, to, checked, ok, mismatches };
  }
}
