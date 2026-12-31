import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SHIPMENT_FLOW, dateRu, formatRub, maskAccount, mskMonthStart, mskParts, type PayoutDetailsInput, type ShipmentRejectInput } from '@aesculap/shared';
import type { Prisma, Shipment, ShipmentStatus, Supplier, User } from '@prisma/client';
import { AlertService } from '../common/alert.service';
import { AuditService } from '../common/audit.service';
import { MailTemplatesService } from '../common/mail-templates.service';
import { config } from '../config';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { StockService } from '../common/stock.service';
import { StorageService } from '../common/storage.service';
import { DeliveryService, parcelOf } from '../delivery/delivery.service';
import { ExternalRefused, eachUntilOutage } from '../common/external';
import { NotificationsService } from '../notifications/notifications.service';
import { catalogChanged } from '../storefront/catalog-cache';
import { OrdersService } from './orders.service';
import { RefundsService } from './refunds.service';

const HOUR = 3600000;
/** Создание заказа в СДЭК занимает до минуты: авторизация, поиск, запрос. Дольше — запрос оборвался вместе с сервером */
const WAYBILL_BUSY_MS = 90_000;
/** Отметка «запрос уже был»: создать можно сразу, но сначала поискать прежний заказ по номеру */
const SEARCH_FIRST = new Date(0);
const ACTIVE_DELIVERY: ShipmentStatus[] = ['handed_over', 'in_transit', 'ready_for_pickup'];
const CLOSED: ShipmentStatus[] = ['cancelled', 'rejected'];
/** Столько после отмены следим, не сдали ли посылку всё равно */
const WATCH_CANCELLED_MS = 14 * 24 * HOUR;
const rank = (s: string) => SHIPMENT_FLOW.indexOf(s as (typeof SHIPMENT_FLOW)[number]);

/** Заказы и выплаты в кабинете поставщика (ТЗ §7.5, §7.8). Всё — только в контексте своего поставщика. */
@Injectable()
export class SupplierOrdersService {
  private readonly logger = new Logger('SupplierOrders');

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly delivery: DeliveryService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly mail: MailTemplatesService,
    private readonly refunds: RefundsService,
    private readonly notifications: NotificationsService,
    private readonly stock: StockService,
    private readonly alerts: AlertService,
    private readonly redis: RedisService,
  ) {}

  private async own(supplier: Supplier, id: string) {
    const s = await this.prisma.shipment.findFirst({
      where: { id, supplierId: supplier.id, status: { not: 'awaiting_payment' } },
      include: { items: true, order: true, supplier: true, events: { orderBy: { at: 'asc' } }, returns: { orderBy: { createdAt: 'desc' } } },
    });
    if (!s) throw new NotFoundException({ message: 'Отправление не найдено' });
    return s;
  }

  async list(supplier: Supplier, q: { status?: string; q?: string }) {
    const where: Prisma.ShipmentWhereInput = { supplierId: supplier.id, status: { not: 'awaiting_payment' } };
    if (q.status === 'action') where.status = { in: ['new', 'confirmed', 'packed'] };
    else if (q.status === 'returns') where.returns = { some: { status: 'requested' } };
    else if (q.status && q.status !== 'all') where.status = q.status as ShipmentStatus;
    const search = q.q?.trim();
    if (search) where.order = { OR: [{ number: { contains: search.split('-')[0] } }, { recipientName: { contains: search, mode: 'insensitive' } }] };
    const rows = await this.prisma.shipment.findMany({
      where,
      include: { items: true, order: true, returns: { where: { status: 'requested' } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const now = Date.now();
    return {
      items: rows.map((s) => ({
        id: s.id,
        number: `${s.order.number}-${s.no}`,
        createdAt: s.createdAt,
        paidAt: s.paidAt,
        status: s.status,
        overdue: s.status === 'new' && !!s.paidAt && now - s.paidAt.getTime() > 24 * HOUR,
        returnRequested: s.returns.length > 0,
        items: s.items.map((i) => `${i.title}, ${i.size} × ${i.qty}`),
        goodsTotal: s.goodsTotal,
        deliveryType: s.deliveryType,
        address: s.address,
        eta: s.eta,
        customer: s.order.recipientName,
        trackNo: s.trackNo,
        // Накладная СДЭК создана — отправление можно выбрать для массовой печати
        hasWaybill: Boolean(s.cdekUuid) && !CLOSED.includes(s.status),
      })),
    };
  }

  async detail(supplier: Supplier, id: string) {
    const s = await this.own(supplier, id);
    // Контакты покупателя видны только пока заказ исполняется (ТЗ §7.5).
    const showContacts = !['delivered', 'cancelled', 'rejected'].includes(s.status) || s.returns.some((r) => r.status === 'requested');
    return {
      id: s.id,
      number: `${s.order.number}-${s.no}`,
      status: s.status,
      createdAt: s.createdAt,
      paidAt: s.paidAt,
      overdue: s.status === 'new' && !!s.paidAt && Date.now() - s.paidAt.getTime() > 24 * HOUR,
      goodsTotal: s.goodsTotal,
      commission: s.commission,
      commissionBp: s.commissionBp,
      deliveryType: s.deliveryType,
      address: s.address,
      deliveryPrice: s.deliveryPrice,
      eta: s.eta,
      trackNo: s.trackNo,
      hasWaybill: Boolean(s.cdekUuid) && !CLOSED.includes(s.status),
      rejectReason: s.rejectReason,
      customer: showContacts ? { name: s.order.recipientName, phone: s.order.recipientPhone, email: s.order.recipientEmail } : { name: s.order.recipientName, phone: null, email: null },
      items: s.items.map((i) => ({ id: i.id, sku: i.sku, title: i.title, size: i.size, heightRange: i.heightRange, color: i.color, price: i.price, qty: i.qty, returnedQty: i.returnedQty, image: this.storage.publicUrl(i.imageKey) })),
      events: s.events.map((e) => ({ status: e.status, note: e.note, at: e.at })),
      returns: s.returns.map((r) => ({
        id: r.id, status: r.status, amount: r.amount, reason: r.reason, rejectReason: r.rejectReason, createdAt: r.createdAt,
        items: (r.items as { itemId: string; qty: number }[]).map((x) => ({ ...x, title: s.items.find((i) => i.id === x.itemId)?.title ?? '' })),
      })),
    };
  }

  /** actor = null — действие через партнёрский API (ключ поставщика указывается в аудите) */
  private async move(supplier: Supplier, id: string, from: ShipmentStatus, to: ShipmentStatus, note: string, actor: User | null, extra: Prisma.ShipmentUpdateManyMutationInput = {}, auditData: Prisma.InputJsonObject = {}) {
    await this.prisma.$transaction(async (tx) => {
      const r = await tx.shipment.updateMany({ where: { id, supplierId: supplier.id, status: from }, data: { status: to, ...extra } });
      if (r.count === 0) throw new ConflictException({ message: 'Статус отправления уже изменился — обновите страницу' });
      await tx.shipmentEvent.create({ data: { shipmentId: id, status: to, note } });
    });
    await this.audit.log(actor?.id ?? null, `shipment.${to}`, 'shipment', id, auditData);
    return this.detail(supplier, id);
  }

  confirm(supplier: Supplier, id: string, actor: User | null, auditData: Prisma.InputJsonObject = {}) {
    return this.move(supplier, id, 'new', 'confirmed', actor ? 'Поставщик подтвердил заказ' : 'Поставщик подтвердил заказ через API', actor, { confirmedAt: new Date() }, auditData);
  }

  pack(supplier: Supplier, id: string, actor: User) {
    return this.move(supplier, id, 'confirmed', 'packed', 'Заказ упакован', actor);
  }

  /** outOfStock — чего не оказалось на складе: эти вещи снимаются с продажи, остальные возвращаются в неё */
  async reject(supplier: Supplier, id: string, input: ShipmentRejectInput, actor: User) {
    const s = await this.own(supplier, id);
    if (!['new', 'confirmed'].includes(s.status)) throw new BadRequestException({ message: 'Отклонить можно только до упаковки' });
    const missing = s.items.filter((i) => input.outOfStock.includes(i.id));
    if (missing.length !== new Set(input.outOfStock).size) throw new BadRequestException({ message: 'Такой вещи нет в отправлении — обновите страницу' });
    const reason = input.reason || (missing.length === s.items.length ? 'Нет в наличии' : `Нет в наличии: ${missing.map((i) => `${i.title}, ${i.size}`).join('; ')}`);
    await this.orders.cancelShipment(s.id, 'rejected', reason, { outOfStock: input.outOfStock });
    if (missing.length) await catalogChanged(this.redis);
    await this.audit.log(actor.id, 'shipment.reject', 'shipment', id, { reason, outOfStock: missing.map((i) => i.sku) });
    return this.detail(supplier, id);
  }

  /** «Накладная СДЭК»: заказ в СДЭК, после чего отправление считается переданным в доставку. */
  async waybill(supplier: Supplier, id: string, actor: User) {
    const s = await this.own(supplier, id);
    if (s.status !== 'packed') throw new BadRequestException({ message: 'Сначала отметьте заказ упакованным' });
    if (!s.cdekUuid && this.delivery.provider.name === 'cdek' && !supplier.cdekShipmentPoint) {
      throw new BadRequestException({ message: 'Укажите в настройках пункт СДЭК, куда сдаёте посылки' });
    }
    const uuid = s.cdekUuid ?? (await this.createCdekOrder(supplier, s));
    // Проверка в СДЭК идёт после создания. Не дождались или связь пропала — заказ создан, его статус дочитает опрос
    const check = await this.delivery.provider.checkOrder(uuid).catch((e: Error) => {
      this.logger.warn(`проверка накладной ${s.id}: ${e.message}`);
      return { state: 'pending' as const };
    });
    if (check.state === 'invalid') {
      await this.dropWaybill(s.id, uuid);
      throw new BadGatewayException({ message: `СДЭК отклонил заказ: ${check.reason}` });
    }
    await this.move(supplier, id, 'packed', 'handed_over', 'Создана накладная СДЭК', actor);
    await this.sync(s.id).catch(() => undefined);
    return this.detail(supplier, id);
  }

  /**
   * Заказ в СДЭК ровно один. Идентификатор сохраняется сразу после ответа; ответ не дошёл — следующая попытка сначала
   * ищет заказ по нашему номеру. Второй одновременный запрос получает отказ, пока первый не закончился.
   */
  private async createCdekOrder(supplier: Supplier, s: Awaited<ReturnType<SupplierOrdersService['own']>>): Promise<string> {
    const provider = this.delivery.provider;
    const now = new Date();
    const busy = s.waybillAskedAt && now.getTime() - s.waybillAskedAt.getTime() < WAYBILL_BUSY_MS;
    // Прежняя отметка — в условии: из двух одновременных запросов дальше пройдёт один
    const taken = busy ? { count: 0 } : await this.prisma.shipment.updateMany({ where: { id: s.id, status: 'packed', cdekUuid: null, waybillAskedAt: s.waybillAskedAt }, data: { waybillAskedAt: now } });
    if (!taken.count) throw new ConflictException({ message: 'Накладная уже создаётся — обновите страницу через минуту' });
    const number = `${s.order.number}-${s.no}`;
    let uuid: string | null = null;
    let asked = false;
    try {
      if (s.waybillAskedAt) uuid = await provider.findOrder(number);
      if (!uuid) {
        asked = true;
        const addr = s.addressJson as { street?: string; flat?: string; city?: string };
        uuid = (
          await provider.createOrder({
            number,
            tariffCode: s.tariffCode,
            shipmentPoint: supplier.cdekShipmentPoint ?? '',
            to: { type: s.deliveryType, cityCode: s.cityCode, pvzCode: s.pvzCode, address: [addr.street, addr.flat && `кв. ${addr.flat}`].filter(Boolean).join(', ') },
            recipient: { name: s.order.recipientName, phone: s.order.recipientPhone, email: s.order.recipientEmail },
            seller: { name: supplier.legalName, inn: supplier.inn, phone: supplier.contactPhone ?? '' },
            parcel: parcelOf(s.items.map((i) => ({ qty: i.qty, weightG: i.weightG }))),
            items: s.items.map((i) => ({ name: `${i.title}, ${i.size}`, sku: i.sku, price: i.price, qty: i.qty, weightG: i.weightG })),
          })
        ).uuid;
      }
    } catch (e) {
      // Нет ответа на создание — заказ мог появиться в СДЭК не сразу: отметка держит повтор полторы минуты, потом ищем
      // его по номеру. Явный отказ — заказа нет, поправить данные и повторить можно тут же
      const unknown = asked && !(e instanceof ExternalRefused);
      const free = unknown ? now : asked && !s.waybillAskedAt ? null : SEARCH_FIRST;
      await this.prisma.shipment.updateMany({ where: { id: s.id, cdekUuid: null }, data: { waybillAskedAt: free } });
      throw e;
    }
    await this.prisma.shipment.update({ where: { id: s.id }, data: { cdekUuid: uuid } });
    return uuid;
  }

  private async dropWaybill(shipmentId: string, uuid: string) {
    await this.prisma.shipment.updateMany({ where: { id: shipmentId, cdekUuid: uuid }, data: { cdekUuid: null, trackNo: null, waybillAskedAt: SEARCH_FIRST } });
  }

  async document(supplier: Supplier, id: string, kind: 'waybill' | 'barcode') {
    const s = await this.own(supplier, id);
    if (!s.cdekUuid) throw new BadRequestException({ message: 'Накладная ещё не создана' });
    if (CLOSED.includes(s.status)) throw new BadRequestException({ message: 'Заказ отменён — посылку сдавать не нужно' });
    return { pdf: await this.delivery.provider.print(s.cdekUuid, kind), name: `${kind === 'waybill' ? 'nakladnaya' : 'etiketka'}-${s.order.number}-${s.no}.pdf` };
  }

  /** Статус из СДЭК: трек, движение по статусам вперёд, событие в таймлайн (ТЗ §10). */
  async sync(shipmentId: string) {
    const s = await this.prisma.shipment.findUnique({ where: { id: shipmentId } });
    if (!s?.cdekUuid) return;
    const st = await this.delivery.provider.getOrder(s.cdekUuid);
    // СДЭК отклонил заказ уже после передачи: накладной нет, и без возврата к шагу «упакован» посылка не уедет
    if (st.statusCode === 'INVALID' && s.status === 'handed_over') {
      const back = await this.prisma.$transaction(async (tx) => {
        const r = await tx.shipment.updateMany({ where: { id: s.id, status: 'handed_over', cdekUuid: s.cdekUuid }, data: { status: 'packed', cdekUuid: null, trackNo: null, waybillAskedAt: SEARCH_FIRST } });
        if (!r.count) return false;
        await tx.shipmentEvent.create({ data: { shipmentId: s.id, status: 'packed', note: 'СДЭК отклонил накладную — её нужно оформить заново' } });
        return true;
      });
      if (!back) return;
      const o = await this.prisma.order.findUniqueOrThrow({ where: { id: s.orderId }, select: { number: true } });
      await this.notifications.notify(s.supplierId, 'order_overdue', {
        title: `Накладная по заказу № ${o.number}-${s.no} отклонена СДЭК`,
        body: 'Проверьте адрес и телефон получателя и создайте накладную ещё раз.',
        link: `/supplier/orders/${s.id}`,
      });
      return;
    }
    const taken = st.status !== null && rank(st.status) > rank('handed_over');
    // Время ставит СДЭК; будущее или раньше самого заказа — его часы врут
    const at = st.acceptedAt && st.acceptedAt > s.createdAt && st.acceptedAt < new Date() ? st.acceptedAt : new Date();
    if (CLOSED.includes(s.status)) {
      if (taken && !s.handedOverAt) await this.sentAnyway(s, at);
      return;
    }
    const data: Prisma.ShipmentUpdateManyMutationInput = {};
    if (st.trackNo && st.trackNo !== s.trackNo) data.trackNo = st.trackNo;
    const forward = st.status && rank(st.status) > rank(s.status) && ACTIVE_DELIVERY.includes(s.status);
    if (forward) {
      data.status = st.status!;
      if (st.status === 'delivered') data.deliveredAt = new Date();
    }
    if (!Object.keys(data).length) return;
    const accepted = forward && s.status === 'handed_over';
    if (accepted) data.handedOverAt = at;
    const done = await this.prisma.$transaction(async (tx) => {
      // Прежний статус — в условии: пока СДЭК отвечал, отправление могли отменить, и «в пути» стёрло бы отмену
      const u = await tx.shipment.updateMany({ where: { id: s.id, status: s.status }, data });
      if (!u.count) return false;
      if (forward) await tx.shipmentEvent.create({ data: { shipmentId: s.id, status: st.status!, note: st.statusName ?? undefined } });
      else if (data.trackNo) await tx.shipmentEvent.create({ data: { shipmentId: s.id, status: 'track', note: `Трек-номер СДЭК: ${st.trackNo}` } });
      // Вместе со статусом: сбой между ними вернул бы проданное в продажу или списал бы вещь дважды
      if (accepted) await this.stock.ship(tx, await tx.shipmentItem.findMany({ where: { shipmentId: s.id } }), at);
      return true;
    });
    // Отменили ровно в этот миг: посылка всё равно уехала
    if (!done && taken) {
      const now = await this.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } });
      if (CLOSED.includes(now.status) && !now.handedOverAt) await this.sentAnyway(now, at);
    }
  }

  /**
   * Заказ отменён, резерв снят и вещь снова в продаже, а СДЭК посылку принял: отмена опоздала, или её сдали по старой
   * накладной. Вещи у поставщика нет — списываем её, а посылку возвращает поддержка: сама она не вернётся.
   */
  private async sentAnyway(s: Shipment, at: Date) {
    const first = await this.prisma.$transaction(async (tx) => {
      const u = await tx.shipment.updateMany({ where: { id: s.id, status: { in: CLOSED }, handedOverAt: null }, data: { handedOverAt: at } });
      if (!u.count) return false;
      await tx.shipmentEvent.create({ data: { shipmentId: s.id, status: s.status, note: 'СДЭК принял посылку отменённого заказа' } });
      await this.stock.ship(tx, await tx.shipmentItem.findMany({ where: { shipmentId: s.id } }), at, { released: true });
      return true;
    });
    if (!first) return;
    const o = await this.prisma.order.findUniqueOrThrow({ where: { id: s.orderId }, select: { number: true } });
    await this.alerts.send(`Отменённый заказ ${o.number}-${s.no} уехал в СДЭК`, 'Заказ отменён, деньги покупателю возвращаются, а СДЭК принял посылку. Оформите её возврат отправителю в личном кабинете СДЭК.');
  }

  async syncByCdekUuid(uuid: string) {
    const s = await this.prisma.shipment.findUnique({ where: { cdekUuid: uuid } });
    if (s) await this.sync(s.id);
  }

  /** Опрос раз в час — на случай потерянных вебхуков СДЭК. */
  async pollAll() {
    // Все, а не первые сколько-то: иначе посылка с потерянным вебхуком могла бы не попасть в опрос никогда
    const ids = (where: Prisma.ShipmentWhereInput) => this.prisma.shipment.findMany({ where: { cdekUuid: { not: null }, ...where }, select: { id: true }, orderBy: { id: 'asc' } });
    const rows = [
      ...(await ids({ status: { in: ACTIVE_DELIVERY } })),
      ...(await ids({ status: { in: CLOSED }, handedOverAt: null, updatedAt: { gt: new Date(Date.now() - WATCH_CANCELLED_MS) } })),
    ];
    const all = await eachUntilOutage(rows, (r) => this.sync(r.id), (r, e) => this.logger.warn(`sync ${r.id}: ${e.message}`));
    if (!all) this.logger.warn('СДЭК не отвечает, статусы дочитаем при следующем опросе');
    return rows.length;
  }

  // ─── возвраты ────────────────────────────────────────────────────────

  async decideReturn(supplier: Supplier, returnId: string, approve: boolean, reason: string | undefined, actor: User) {
    const rr = await this.prisma.returnRequest.findFirst({ where: { id: returnId, shipment: { supplierId: supplier.id } }, include: { shipment: { include: { items: true, supplier: true, order: true } } } });
    if (!rr) throw new NotFoundException();
    if (rr.status !== 'requested') throw new ConflictException({ message: 'Заявка уже рассмотрена' });
    if (!approve) {
      if (!reason) throw new BadRequestException({ message: 'Укажите причину отказа', errors: { reason: 'Укажите причину' } });
      // Тем временем возврат могла оформить поддержка: деньги уже ушли, отказ покупателю был бы неправдой
      const r = await this.prisma.returnRequest.updateMany({ where: { id: rr.id, status: 'requested' }, data: { status: 'rejected', rejectReason: reason, decidedAt: new Date() } });
      if (!r.count) throw new ConflictException({ message: 'Заявка уже рассмотрена' });
      await this.prisma.shipmentEvent.create({ data: { shipmentId: rr.shipmentId, status: 'return_rejected', note: reason } });
    } else {
      const lines = (rr.items as { itemId: string; qty: number }[]).map((x) => ({ item: rr.shipment.items.find((i) => i.id === x.itemId)!, qty: x.qty }));
      if (lines.some((l) => !l.item) || new Set(lines.map((l) => l.item.id)).size !== lines.length) throw new BadRequestException({ message: 'Заявка на возврат повреждена' });
      // Решение, количество к возврату и сам возврат — вместе: повторное одобрение и превышение купленного невозможны
      const refundId = await this.prisma.$transaction(async (tx) => {
        await this.refunds.lockOrder(tx, rr.shipment.orderId);
        const r = await tx.returnRequest.updateMany({ where: { id: rr.id, status: 'requested' }, data: { status: 'approved', decidedAt: new Date() } });
        if (r.count === 0) throw new ConflictException({ message: 'Заявка уже рассмотрена' });
        for (const l of lines) {
          const n = await tx.$executeRaw`UPDATE shipment_items SET "returnedQty" = "returnedQty" + ${l.qty} WHERE id = ${l.item.id}::uuid AND "returnedQty" + ${l.qty} <= qty`;
          if (n === 0) throw new BadRequestException({ message: `«${l.item.title}»: к возврату больше, чем куплено` });
        }
        return (await this.refunds.plan(tx, this.orders.refundPlan(rr.shipment, lines, false, `Возврат: ${rr.reason}`, `return:${rr.id}`))).id;
      });
      const res = await this.refunds.send(refundId);
      // Отказ платёжки уже вернул заявку и количество как было — её можно одобрить снова
      if (res.result === 'refused') throw new BadGatewayException({ message: 'Платёжный сервис отклонил возврат. Заявка осталась открытой: повторите позже — поддержка уже знает.' });
      await this.prisma.shipmentEvent.create({ data: { shipmentId: rr.shipmentId, status: 'return_approved', note: res.result === 'done' ? 'Возврат принят, деньги возвращены' : 'Возврат принят, деньги возвращаются' } });
    }
    await this.audit.log(actor.id, approve ? 'return.approve' : 'return.reject', 'return', rr.id, { reason });
    // Покупателю — итог заявки
    const shipmentNumber = `${rr.shipment.order.number}-${rr.shipment.no}`;
    const orderUrl = `${config.webOrigin}/account/orders/${rr.shipment.order.number}`;
    if (approve) await this.mail.later('order.return_approved', rr.shipment.order.recipientEmail, { 'shipment.number': shipmentNumber, amount: formatRub(rr.amount), orderUrl });
    else await this.mail.later('order.return_rejected', rr.shipment.order.recipientEmail, { 'shipment.number': shipmentNumber, reason, orderUrl });
    return this.detail(supplier, rr.shipmentId);
  }

  // ─── выплаты ─────────────────────────────────────────────────────────

  async payouts(supplier: Supplier, q: { from?: string; to?: string }) {
    const now = new Date();
    const monthStart = mskMonthStart(mskParts(now).year, mskParts(now).month);
    const day = (v: string) => {
      const d = new Date(`${v}T00:00:00+03:00`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime())) throw new BadRequestException({ message: 'Дата в формате ГГГГ-ММ-ДД' });
      return d;
    };
    const from = q.from ? day(q.from) : new Date(now.getTime() - 90 * 86400000);
    const to = q.to ? new Date(day(q.to).getTime() + 86400000) : new Date(now.getTime() + 60000);
    const [rows, month] = await Promise.all([
      this.prisma.payout.findMany({ where: { supplierId: supplier.id, createdAt: { gte: from, lt: to } }, include: { shipment: { include: { order: true } }, registry: true }, orderBy: { createdAt: 'desc' }, take: 500 }),
      this.prisma.payout.aggregate({ where: { supplierId: supplier.id, createdAt: { gte: monthStart } }, _sum: { transferred: true } }),
    ]);
    return {
      payoutStatus: supplier.payoutStatus,
      accountId: supplier.yookassaAccountId,
      commissionBp: supplier.commissionBp,
      monthTransferred: month._sum.transferred ?? 0,
      details: supplier.payoutLegalName
        ? { legalName: supplier.payoutLegalName, inn: supplier.payoutInn, account: maskAccount(supplier.payoutAccount), bik: supplier.payoutBik, requestedAt: supplier.payoutRequestedAt }
        : null,
      items: rows.map((p) => ({
        id: p.id, kind: p.kind, number: `${p.shipment.order.number}-${p.shipment.no}`, shipmentId: p.shipmentId,
        amountGoods: p.amountGoods, commission: p.commission, transferred: p.transferred, createdAt: p.createdAt,
        // Способ перечисления: сплит ЮKassa или реестр платформы (аварийный режим, ТЗ §8)
        method: !p.manual ? ('split' as const) : p.registry ? ('registry' as const) : ('registry_pending' as const),
        registryNumber: p.registry?.number ?? null,
      })),
    };
  }

  /** Отчёт агента за месяц (CSV, разделитель «;» — открывается в Excel). */
  async report(supplier: Supplier, month: string) {
    const m = /^(\d{4})-(\d{2})$/.exec(month);
    if (!m) throw new BadRequestException({ message: 'Месяц в формате ГГГГ-ММ' });
    const from = mskMonthStart(Number(m[1]), Number(m[2]) - 1);
    const to = mskMonthStart(Number(m[1]), Number(m[2]));
    const rows = await this.prisma.payout.findMany({ where: { supplierId: supplier.id, createdAt: { gte: from, lt: to } }, include: { shipment: { include: { order: true } }, registry: true }, orderBy: { createdAt: 'asc' } });
    const how = (p: (typeof rows)[number]) => (!p.manual ? 'ЮKassa' : p.registry ? `Реестр ${p.registry.number}${p.registry.paidAt ? `, оплачен ${dateRu(p.registry.paidAt, {})}` : ''}` : 'Ожидает реестра');
    const rub = (k: number) => (k / 100).toFixed(2).replace('.', ',');
    const lines = [
      `Отчёт агента;${supplier.legalName};ИНН ${supplier.inn};${month}`,
      'Дата;Отправление;Операция;Сумма товаров;Вознаграждение агента;Перечислено принципалу;Способ перечисления',
      ...rows.map((p) => [dateRu(p.createdAt, {}), `${p.shipment.order.number}-${p.shipment.no}`, p.kind === 'sale' ? 'Продажа' : 'Возврат', rub(p.amountGoods), rub(p.commission), rub(p.transferred), how(p)].join(';')),
      ['Итого', '', '', rub(rows.reduce((s, p) => s + p.amountGoods, 0)), rub(rows.reduce((s, p) => s + p.commission, 0)), rub(rows.reduce((s, p) => s + p.transferred, 0))].join(';'),
    ];
    return { csv: `﻿${lines.join('\r\n')}\r\n`, name: `otchet-agenta-${month}.csv` };
  }

  /** Новые реквизиты = повторная проверка в ЮKassa: выплаты на паузе до подтверждения (ТЗ §7.8). */
  async setDetails(supplier: Supplier, input: PayoutDetailsInput, actor: User) {
    await this.prisma.supplier.update({
      where: { id: supplier.id },
      data: { payoutLegalName: input.legalName, payoutInn: input.inn, payoutAccount: input.account, payoutBik: input.bik, payoutRequestedAt: new Date(), payoutStatus: 'in_review' },
    });
    await this.audit.log(actor.id, 'supplier.payout_details', 'supplier', supplier.id, { inn: input.inn, bik: input.bik, account: maskAccount(input.account) });
    return this.payouts(await this.prisma.supplier.findUniqueOrThrow({ where: { id: supplier.id } }), {});
  }

  /** Плитки дашборда по заказам */
  async counters(supplier: Supplier) {
    const day = new Date(Date.now() - 24 * HOUR);
    const now = new Date();
    const monthStart = mskMonthStart(mskParts(now).year, mskParts(now).month);
    const [fresh, overdue, toShip, returns, sales, zeroInCapsules] = await Promise.all([
      this.prisma.shipment.count({ where: { supplierId: supplier.id, status: 'new' } }),
      this.prisma.shipment.count({ where: { supplierId: supplier.id, status: 'new', paidAt: { lt: day } } }),
      this.prisma.shipment.count({ where: { supplierId: supplier.id, status: { in: ['confirmed', 'packed'] } } }),
      this.prisma.returnRequest.count({ where: { status: 'requested', shipment: { supplierId: supplier.id } } }),
      // Продажи за месяц — оплаченные товары за вычетом возвратов (по строкам выплат)
      this.prisma.payout.aggregate({ where: { supplierId: supplier.id, createdAt: { gte: monthStart } }, _sum: { amountGoods: true } }),
      this.prisma.product.count({ where: { supplierId: supplier.id, variants: { some: { available: 0, capsuleItems: { some: {} } } } } }),
    ]);
    return { fresh, overdue, toShip, returns, salesMonth: sales._sum.amountGoods ?? 0, zeroInCapsules };
  }
}
