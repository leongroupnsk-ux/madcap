import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { dateRu, maskAccount, mskMonthStart, mskParts, shipDeadline, type PayoutDetailsInput, type ShipmentRejectInput } from '@aesculap/shared';
import type { Prisma, ReturnRequest, ShipmentStatus, Supplier, User } from '@prisma/client';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { StorageService } from '../common/storage.service';
import { config } from '../config';
import { DeliveryService } from '../delivery/delivery.service';
import { NotificationsService } from '../notifications/notifications.service';
import { catalogChanged } from '../storefront/catalog-cache';
import { OrdersService } from './orders.service';
import { OPEN_RETURNS, SUPPLIER_TURN, returnView, sendBack, supplierTurn } from './return-view';
import { ShippingService, entranceLine } from './shipping.service';

const HOUR = 3600000;
const CLOSED: ShipmentStatus[] = ['cancelled', 'rejected'];
/** Столько после отказа в возврате поставщик видит контакты покупателя: вещь может ещё ехать к нему, и её нужно отправить обратно */
const SEND_BACK_MS = 30 * 24 * HOUR;
/** Не подтвердил за сутки или не отгрузил в срок */
const isOverdue = (s: { status: ShipmentStatus; paidAt: Date | null; shipBy: Date | null }) =>
  s.status === 'new' ? !!s.paidAt && Date.now() - s.paidAt.getTime() > 24 * HOUR : ['confirmed', 'packed'].includes(s.status) && !!s.shipBy && s.shipBy < new Date();

/** Заказы и выплаты в кабинете поставщика (ТЗ §7.5, §7.8). Всё — только в контексте своего поставщика. */
@Injectable()
export class SupplierOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly delivery: DeliveryService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly shipping: ShippingService,
    private readonly redis: RedisService,
    private readonly notifications: NotificationsService,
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
    if (q.status === 'action') where.AND = { OR: [{ status: { in: ['new', 'confirmed', 'packed'] } }, { returns: { some: SUPPLIER_TURN } }] };
    else if (q.status === 'returns') where.returns = { some: { status: { in: OPEN_RETURNS } } };
    else if (q.status === 'undelivered') where.status = { in: ['returning', 'returned', 'lost'] };
    else if (q.status && q.status !== 'all') where.status = q.status as ShipmentStatus;
    const search = q.q?.trim();
    if (search) where.order = { OR: [{ number: { contains: search.split('-')[0] } }, { recipientName: { contains: search, mode: 'insensitive' } }] };
    const rows = await this.prisma.shipment.findMany({
      where,
      include: { items: true, order: true, returns: { where: { status: { in: OPEN_RETURNS } } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return {
      items: rows.map((s) => ({
        id: s.id,
        number: `${s.order.number}-${s.no}`,
        createdAt: s.createdAt,
        paidAt: s.paidAt,
        status: s.status,
        overdue: isOverdue(s),
        shipBy: ['confirmed', 'packed'].includes(s.status) ? s.shipBy : null,
        returnRequested: s.returns.length > 0,
        returnAction: s.returns.some(supplierTurn),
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
    // Контакты покупателя видны только пока заказ исполняется (ТЗ §7.5). Отказали в возврате, а вещь у поставщика или в пути к нему — её ещё отправлять обратно
    const toSend = (r: ReturnRequest) => sendBack(r, s) && r.decidedAt !== null && r.decidedAt.getTime() > Date.now() - SEND_BACK_MS;
    const showContacts = !['delivered', 'cancelled', 'rejected', 'returned', 'lost'].includes(s.status) || s.returns.some((r) => OPEN_RETURNS.includes(r.status) || toSend(r));
    const door = s.deliveryType === 'courier' ? (s.addressJson as { entrance?: string; floor?: string; intercom?: string; comment?: string }) : null;
    return {
      id: s.id,
      number: `${s.order.number}-${s.no}`,
      status: s.status,
      createdAt: s.createdAt,
      paidAt: s.paidAt,
      overdue: isOverdue(s),
      shipBy: ['confirmed', 'packed'].includes(s.status) ? s.shipBy : null,
      goodsTotal: s.goodsTotal,
      commission: s.commission,
      commissionBp: s.commissionBp,
      deliveryType: s.deliveryType,
      address: s.address,
      entrance: showContacts && door ? entranceLine(door) || null : null,
      comment: showContacts ? (door?.comment ?? null) : null,
      deliveryPrice: s.deliveryPrice,
      eta: s.eta,
      trackNo: s.trackNo,
      hasWaybill: Boolean(s.cdekUuid) && !CLOSED.includes(s.status),
      rejectReason: s.rejectReason,
      customer: showContacts ? { name: s.order.recipientName, phone: s.order.recipientPhone, email: s.order.recipientEmail } : { name: s.order.recipientName, phone: null, email: null },
      items: s.items.map((i) => ({ id: i.id, sku: i.sku, title: i.title, size: i.size, heightRange: i.heightRange, color: i.color, price: i.price, qty: i.qty, returnedQty: i.returnedQty, image: this.storage.publicUrl(i.imageKey) })),
      events: s.events.map((e) => ({ status: e.status, note: e.note, at: e.at })),
      returns: s.returns.map((r) => returnView(r, s)),
      /** Подставляется в согласие на возврат */
      returnAddress: supplier.returnAddress || supplier.warehouseAddress || '',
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

  /** С подтверждения идёт срок отгрузки: его поставщик сам указал в настройках */
  confirm(supplier: Supplier, id: string, actor: User | null, auditData: Prisma.InputJsonObject = {}) {
    const now = new Date();
    return this.move(supplier, id, 'new', 'confirmed', actor ? 'Поставщик подтвердил заказ' : 'Поставщик подтвердил заказ через API', actor, { confirmedAt: now, shipBy: shipDeadline(now, supplier.shipDays) }, auditData);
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

  /** «Накладная СДЭК»: заказ в СДЭК. Повторный запрос второго заказа не создаёт */
  async waybill(supplier: Supplier, id: string, actor: User) {
    const s = await this.own(supplier, id);
    if (s.status !== 'packed') throw new BadRequestException({ message: s.status === 'confirmed' ? 'Сначала отметьте заказ упакованным' : 'Накладную можно создать только у упакованного заказа' });
    if (!s.cdekUuid && this.delivery.provider.name === 'cdek' && !supplier.cdekShipmentPoint) {
      throw new BadRequestException({ message: 'Укажите в настройках пункт СДЭК, куда сдаёте посылки' });
    }
    await this.shipping.waybill(s);
    if (!s.cdekUuid) await this.audit.log(actor.id, 'shipment.waybill', 'shipment', id);
    return this.detail(supplier, id);
  }

  async document(supplier: Supplier, id: string, kind: 'waybill' | 'barcode') {
    const s = await this.own(supplier, id);
    if (!s.cdekUuid) throw new BadRequestException({ message: 'Накладная ещё не создана' });
    if (CLOSED.includes(s.status)) throw new BadRequestException({ message: 'Заказ отменён — посылку сдавать не нужно' });
    return { pdf: await this.delivery.provider.print(s.cdekUuid, kind), name: `${kind === 'waybill' ? 'nakladnaya' : 'etiketka'}-${s.order.number}-${s.no}.pdf` };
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
        amountGoods: p.amountGoods, commission: p.commission, transferred: p.transferred, createdAt: p.createdAt, baseBp: p.shipment.commissionBp,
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
    const account = maskAccount(input.account);
    await this.audit.log(actor.id, 'supplier.payout_details', 'supplier', supplier.id, { inn: input.inn, bik: input.bik, account });
    // Реквизиты мог сменить тот, кто узнал чужой пароль: об этом узнают все владельцы кабинета
    const effects = `Пока мы их проверяем, выплаты на этот счёт не идут${config.storefrontRequirePayouts ? ', а товары скрыты с витрины' : ''}.`;
    await this.notifications.tellOwners(
      supplier.id,
      'supplier.payout_details_changed',
      { 'supplier.name': supplier.legalName, account, effects },
      { title: 'Изменены реквизиты выплат', body: `Счёт ${account}. ${effects} Если это сделали не вы, смените пароль и напишите в поддержку.`, link: '/supplier/payouts' },
    );
    return this.payouts(await this.prisma.supplier.findUniqueOrThrow({ where: { id: supplier.id } }), {});
  }

  /** Плитки дашборда по заказам */
  async counters(supplier: Supplier) {
    const day = new Date(Date.now() - 24 * HOUR);
    const now = new Date();
    const monthStart = mskMonthStart(mskParts(now).year, mskParts(now).month);
    const [fresh, overdue, toShip, lateToShip, returns, sales, zeroInCapsules] = await Promise.all([
      this.prisma.shipment.count({ where: { supplierId: supplier.id, status: 'new' } }),
      this.prisma.shipment.count({ where: { supplierId: supplier.id, status: 'new', paidAt: { lt: day } } }),
      this.prisma.shipment.count({ where: { supplierId: supplier.id, status: { in: ['confirmed', 'packed'] } } }),
      this.prisma.shipment.count({ where: { supplierId: supplier.id, status: { in: ['confirmed', 'packed'] }, shipBy: { lt: now } } }),
      this.prisma.returnRequest.count({ where: { ...SUPPLIER_TURN, shipment: { supplierId: supplier.id } } }),
      // Продажи за месяц — оплаченные товары за вычетом возвратов (по строкам выплат)
      this.prisma.payout.aggregate({ where: { supplierId: supplier.id, createdAt: { gte: monthStart } }, _sum: { amountGoods: true } }),
      this.prisma.product.count({ where: { supplierId: supplier.id, variants: { some: { available: 0, capsuleItems: { some: {} } } } } }),
    ]);
    return { fresh, overdue, toShip, lateToShip, returns, salesMonth: sales._sum.amountGoods ?? 0, zeroInCapsules };
  }
}
