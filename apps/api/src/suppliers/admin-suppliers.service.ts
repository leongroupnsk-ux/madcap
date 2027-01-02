import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  SUPPLIER_STATUS_LABEL, canAccess, dateTimeRu, type SupplierRequisitesInput, type SupplierStatusInput, type SupplierTermsInput,
} from '@aesculap/shared';
import { Prisma, type ShipmentStatus, type Supplier, type User } from '@prisma/client';
import { accessOpen } from '../auth/access';
import { AuthService } from '../auth/auth.service';
import { AlertService } from '../common/alert.service';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { RateLimitService } from '../common/rate-limit.service';
import { WAITING } from '../common/waiting';
import { config } from '../config';
import { NotificationsService } from '../notifications/notifications.service';
import { PENDING_REQUEST, checkedView, reviewView } from '../orders/payout-view';
import { OPEN_RETURNS, SEND_BACK_MS, SUPPLIER_TURN, overdueWhere, sendBack } from '../orders/return-view';
import { visibleWhere } from '../storefront/catalog.service';
import { HISTORY_ACTIONS, historyLine, termsChanges, type RequisitesField } from './supplier-history';

const DAY = 86_400_000;
/** Больше в списке не показываем — дальше ищут по названию или ИНН */
const LIST = 200;
const ON_THE_WAY: ShipmentStatus[] = ['handed_over', 'in_transit', 'ready_for_pickup', 'returning'];
const IN_WORK: ShipmentStatus[] = ['new', 'confirmed', 'packed', 'handed_over', 'in_transit', 'ready_for_pickup'];
const INN_LOCKED = 'У поставщика есть заказы — ИНН изменить нельзя. Другое юрлицо подключается новой заявкой.';
const notFound = () => new NotFoundException({ message: 'Поставщик не найден' });

/** Товары скрыты с витрины, пока не подключены выплаты (в проде): одного статуса «Работает» для продаж мало */
const hiddenByPayouts = (s: { payoutStatus: string }) => config.storefrontRequirePayouts && s.payoutStatus !== 'active';

type Change = Pick<SupplierStatusInput, 'from' | 'to'>;
const titleOf = ({ from, to }: Change) => {
  if (to === 'blocked') return 'Кабинет поставщика заблокирован';
  if (from === 'pending') return 'Кабинет поставщика открыт';
  const sales = to === 'active' ? 'возобновлены' : 'приостановлены';
  return from === 'blocked' ? `Кабинет снова открыт, продажи ${sales}` : `Продажи ${sales}`;
};
/** Что теперь с товарами, заказами и деньгами — для письма и колокольчика поставщика */
function effects({ from, to }: Change, s: Supplier): string[] {
  const opened = from === 'pending' ? ['Кабинет и API открыты.'] : from === 'blocked' ? ['Кабинет и API снова открыты. Проверьте остатки и цены: пока кабинет был закрыт, они не обновлялись. Отменённые за это время заказы не восстановятся.'] : [];
  if (to === 'blocked') {
    return [
      'Товары сняты с витрины, кабинет и API закрыты.',
      'Заказы, которые не оплачены или вами ещё не подтверждены, отменятся, деньги вернутся покупателям. По подтверждённым, но не сданным в СДЭК заказам и по возвратам решение примет поддержка. Посылки, которые уже у СДЭК, доедут до покупателей.',
      'Деньги, которые мы ещё не перечислили, удержаны, пока кабинет заблокирован.',
    ];
  }
  if (to === 'paused') {
    return [
      ...opened,
      'Товары не видны покупателям, новых заказов не будет.',
      'Текущие заказы отправляйте как обычно. Заказы, которые уже оформлены, но не оплачены, покупатели ещё могут оплатить. Возвраты и выплаты идут как обычно.',
    ];
  }
  return [...opened, hiddenByPayouts(s) ? 'Товары появятся на витрине, когда будут подключены выплаты.' : 'Опубликованные товары, которые есть в наличии, видны покупателям.'];
}

/** Поставщики в админке (ТЗ §8): список с тем, что требует внимания, карточка, статус, условия и реквизиты. */
@Injectable()
export class AdminSuppliersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly auth: AuthService,
    private readonly limits: RateLimitService,
    private readonly alerts: AlertService,
  ) {}

  // ─── просмотр ────────────────────────────────────────────────────────

  async list({ q, filter }: { q?: string; filter?: string }) {
    const now = new Date();
    const and: Prisma.SupplierWhereInput[] = [];
    const requisites = { payoutRequests: { some: WAITING.requisites } };
    if (filter === 'active' || filter === 'paused' || filter === 'blocked') and.push({ status: filter });
    else if (filter === 'in_review') and.push(requisites);
    else if (filter === 'attention') and.push({ OR: [requisites, { shipments: { some: overdueWhere(now) } }, { shipments: { some: { returns: { some: SUPPLIER_TURN } } } }] });
    const term = q?.trim();
    if (term) {
      const like = { contains: term, mode: 'insensitive' as const };
      const digits = term.replace(/\D/g, '');
      and.push({
        OR: [
          { legalName: like },
          { inn: { contains: term } },
          { contactEmail: like },
          { members: { some: { user: { email: like } } } },
          ...(digits.length >= 4 ? [{ contactPhone: { contains: digits.slice(-10) } }] : []),
        ],
      });
    }
    const rows = await this.prisma.supplier.findMany({ where: { AND: and }, include: { payoutRequests: { where: WAITING.requisites, select: { id: true } } }, orderBy: { legalName: 'asc' }, take: LIST + 1 });
    const shown = rows.slice(0, LIST);
    const count = await this.counters(shown.map((s) => s.id), now);
    const items = shown.map((s) => ({
      id: s.id, legalName: s.legalName, inn: s.inn, status: s.status, payoutStatus: s.payoutStatus, requisites: s.payoutRequests.length > 0, commissionBp: s.commissionBp, vatCode: s.vatCode, ...count(s.id),
    }));
    const urgent = (s: (typeof items)[number]) => s.overdue > 0 || s.returns > 0 || s.requisites;
    return { items: [...items.filter(urgent), ...items.filter((s) => !urgent(s))], more: rows.length > LIST };
  }

  /** Числа по поставщикам: запросов всегда одинаково, сколько бы поставщиков ни было */
  private async counters(ids: string[], now = new Date()) {
    const supplierId = { in: ids };
    const shipments = (where: Prisma.ShipmentWhereInput) => this.prisma.shipment.groupBy({ by: ['supplierId'], where: { AND: [{ supplierId }, where] }, _count: true });
    const products = (where: Prisma.ProductWhereInput) => this.prisma.product.groupBy({ by: ['supplierId'], where: { AND: [{ supplierId }, where] }, _count: true });
    const [onSale, published, toModerate, articles, collections, inWork, overdue, returns] = await Promise.all([
      products(visibleWhere()),
      products({ moderationStatus: 'published' }),
      products({ OR: [{ moderationStatus: 'pending' }, { revisions: { some: { status: 'pending' } } }] }),
      this.prisma.article.groupBy({ by: ['supplierId'], where: { supplierId, status: 'pending' }, _count: true }),
      this.prisma.collection.groupBy({ by: ['supplierId'], where: { supplierId, status: 'pending' }, _count: true }),
      shipments({ status: { in: IN_WORK } }),
      shipments(overdueWhere(now)),
      // Открытая заявка у отправления одна: отправлений столько же, сколько заявок
      shipments({ returns: { some: SUPPLIER_TURN } }),
    ]);
    const of = (rows: { supplierId: string | null; _count: number }[], id: string) => rows.find((r) => r.supplierId === id)?._count ?? 0;
    return (id: string) => ({
      onSale: of(onSale, id), published: of(published, id), moderation: of(toModerate, id) + of(articles, id) + of(collections, id),
      inWork: of(inWork, id), overdue: of(overdue, id), returns: of(returns, id),
    });
  }

  /** Сотрудник видит только то, что открыто его роли: деньги и реквизиты выплат — с разделом «Выплаты», историю — владелец */
  async card(id: string, admin: User) {
    const can = {
      pause: canAccess(admin.staffRole, 'supplierPause'), terms: canAccess(admin.staffRole, 'supplierTerms'), orders: canAccess(admin.staffRole, 'orders'),
      payouts: canAccess(admin.staffRole, 'payouts'), moderation: canAccess(admin.staffRole, 'moderation'), users: canAccess(admin.staffRole, 'users'),
    };
    const s = await this.prisma.supplier.findUnique({
      where: { id },
      include: {
        members: { orderBy: { role: 'asc' }, include: { user: { include: { tokens: { where: { type: 'supplier_invite' }, orderBy: { createdAt: 'desc' }, take: 1 } } } } },
        application: { select: { id: true, createdAt: true } },
        payoutRequests: PENDING_REQUEST,
        feedSchedule: true,
        _count: { select: { shipments: true, apiKeys: { where: { revokedAt: null } } } },
      },
    });
    if (!s) throw notFound();
    const [count, sales, log] = await Promise.all([
      this.counters([id]),
      can.payouts ? this.prisma.payout.aggregate({ where: { supplierId: id, createdAt: { gte: new Date(Date.now() - 30 * DAY) } }, _sum: { amountGoods: true, commission: true, transferred: true } }) : null,
      can.terms
        ? this.prisma.auditLog.findMany({
            where: { action: { in: HISTORY_ACTIONS }, OR: [{ entity: 'supplier', entityId: id }, ...(s.application ? [{ entity: 'supplier_application', entityId: s.application.id }] : [])] },
            include: { actor: { select: { email: true } } },
            orderBy: { at: 'desc' },
            take: 20,
          })
        : null,
    ]);
    const now = new Date();
    return {
      id: s.id, legalName: s.legalName, inn: s.inn, kpp: s.kpp ?? '', status: s.status, statusReason: s.statusReason, statusAt: s.statusAt, createdAt: s.createdAt, appliedAt: s.application?.createdAt ?? null,
      contact: { name: s.contactName ?? '', phone: s.contactPhone ?? '', email: s.contactEmail ?? '' },
      innLocked: s._count.shipments > 0,
      terms: { commissionBp: s.commissionBp, vatCode: s.vatCode },
      payoutStatus: s.payoutStatus,
      hiddenByPayouts: hiddenByPayouts(s),
      warehouse: { address: s.warehouseAddress ?? '', cityCode: s.cdekCityCode, shipDays: s.shipDays, shipmentPoint: s.cdekShipmentPoint ?? '', returnAddress: s.returnAddress ?? '' },
      counters: count(id),
      payout: sales && {
        accountId: s.yookassaAccountId, requestedAt: s.payoutRequestedAt, details: checkedView(s), request: reviewView(s),
        month: { goods: sales._sum.amountGoods ?? 0, commission: sales._sum.commission ?? 0, transferred: sales._sum.transferred ?? 0 },
      },
      members: s.members.map(({ role, user: u }) => ({
        userId: u.id, email: u.email, role, lastActiveAt: accessOpen(u) ? u.lastActiveAt : null, twoFactor: Boolean(u.totpEnabledAt), canResetCode: can.terms && Boolean(u.totpEnabledAt) && u.id !== admin.id, blocked: Boolean(u.blockedAt), blockReason: u.blockReason,
        /** Новый пароль ещё не задан: приглашение ещё действует, истекло или его не было — аккаунт завели раньше */
        invite: accessOpen(u) ? null : !u.tokens[0] ? ('none' as const) : !u.tokens[0].usedAt && u.tokens[0].expiresAt > now ? ('sent' as const) : ('expired' as const),
      })),
      // В ссылке на фид бывает пароль или ключ: сотруднику хватает адреса сайта
      catalog: { feed: s.ymlFeedUrl ? (URL.parse(s.ymlFeedUrl)?.host ?? 'указан') : null, feedPaused: Boolean(s.feedSchedule?.pausedAt), feedFailures: s.feedSchedule?.failures ?? 0, feedAt: s.feedSchedule?.lastRunAt ?? null, apiKeys: s._count.apiKeys },
      history: log && log.map((r) => ({ id: r.id, at: r.at, actor: r.actor?.email ?? 'система', ...historyLine(r.action, r.data) })),
      can,
    };
  }

  /** Сколько чего затронет смена статуса. Сами последствия выполняют витрина и фоновые проверки заказов — по статусу поставщика */
  async impact(id: string) {
    const s = await this.prisma.supplier.findUnique({ where: { id } });
    if (!s) throw notFound();
    const shipment = { supplierId: id };
    const due = { supplierId: id, manual: true };
    const [onSale, ready, unpaid, fresh, toShip, onTheWay, returns, requested, toSendBack, registry, formed, owners] = await Promise.all([
      this.prisma.product.count({ where: { AND: [{ supplierId: id }, visibleWhere()] } }),
      this.prisma.product.count({ where: { AND: [{ supplierId: id }, visibleWhere(s.status)] } }),
      this.prisma.order.count({ where: { status: 'pending_payment', shipments: { some: shipment } } }),
      this.prisma.shipment.aggregate({ where: { ...shipment, status: 'new' }, _count: true, _sum: { goodsTotal: true, deliveryPrice: true } }),
      this.prisma.shipment.count({ where: { ...shipment, status: { in: ['confirmed', 'packed'] } } }),
      this.prisma.shipment.count({ where: { ...shipment, status: { in: ON_THE_WAY } } }),
      this.prisma.returnRequest.count({ where: { shipment, status: { in: OPEN_RETURNS } } }),
      this.prisma.returnRequest.count({ where: { shipment, status: 'requested' } }),
      this.toSendBack(id),
      this.prisma.payout.aggregate({ where: { ...due, registryId: null }, _sum: { transferred: true } }),
      this.prisma.payout.aggregate({ where: { ...due, registry: { paidAt: null } }, _sum: { transferred: true } }),
      this.prisma.supplierMember.count({ where: { supplierId: id, role: 'owner', user: { deletedAt: null, blockedAt: null } } }),
    ]);
    return {
      status: s.status, onSale, ready, hiddenByPayouts: hiddenByPayouts(s), unpaid, fresh: { count: fresh._count, sum: (fresh._sum.goodsTotal ?? 0) + (fresh._sum.deliveryPrice ?? 0) },
      toShip, onTheWay, returns, requested, toSendBack: toSendBack.length, registry: registry._sum.transferred ?? 0, formed: formed._sum.transferred ?? 0, owners,
    };
  }

  /** В возврате отказали, а вещь у поставщика или едет к нему: он должен отправить её обратно покупателю */
  private async toSendBack(id: string) {
    const rows = await this.prisma.returnRequest.findMany({
      where: { shipment: { supplierId: id }, status: 'rejected', decidedAt: { gt: new Date(Date.now() - SEND_BACK_MS) }, OR: [{ sentAt: { not: null } }, { receivedAt: { not: null } }] },
      include: { shipment: { include: { items: true, events: true, order: { select: { number: true } } } } },
      orderBy: { decidedAt: 'asc' },
    });
    return rows.filter((r) => sendBack(r, r.shipment));
  }

  /** Покупателю в заказе уже сказано, что об отправке договорится поддержка, — значит, она должна об этом узнать */
  private async tellSendBack(s: Supplier) {
    const rows = await this.toSendBack(s.id);
    if (!rows.length) return;
    const number = (r: (typeof rows)[number]) => `${r.shipment.order.number}-${r.shipment.no}`;
    const orders = [...new Set(rows.map((r) => r.shipment.order.number))];
    await this.alerts.send(
      `Верните вещь покупателю, поставщик заблокирован: заказ ${number(rows[0]!)}${rows.length > 1 ? ` и ещё ${rows.length - 1}` : ''}`,
      `В возврате раньше отказали, и вещь должен был отправить обратно поставщик. Узнайте, отправил ли он её, и, если нет, договоритесь об отправке: ${s.legalName}${s.contactPhone ? `, ${s.contactPhone}` : ''}.\n${rows
        .map((r) => `${number(r)}: вещь ${r.receivedAt ? 'у поставщика' : 'едет к поставщику'}${orders.length > 1 ? `\n${config.webOrigin}/admin/orders/${r.shipment.order.number}` : ''}`)
        .join('\n')}`,
      { event: 'order_problem', link: orders.length > 1 ? `/admin/orders?supplier=${s.id}` : `/admin/orders/${orders[0]}` },
    );
  }

  // ─── решения ─────────────────────────────────────────────────────────

  async setStatus(id: string, { from, to, reason }: SupplierStatusInput, admin: User) {
    const ownerOnly = to === 'blocked' || from === 'blocked' || from === 'pending';
    if (!canAccess(admin.staffRole, ownerOnly ? 'supplierTerms' : 'supplierPause')) {
      throw new ForbiddenException({ message: ownerOnly ? 'Заблокировать поставщика или открыть ему кабинет может только владелец площадки' : 'Приостановить и возобновить продажи могут поддержка и владелец площадки' });
    }
    await this.prisma.$transaction(async (tx) => {
      const back = to === 'active';
      const u = await tx.supplier.updateMany({ where: { id, status: from }, data: { status: to, statusReason: back ? null : reason, statusAt: back ? null : new Date() } });
      if (!u.count) {
        const now = await tx.supplier.findUnique({ where: { id }, select: { status: true } });
        if (!now) throw notFound();
        throw new ConflictException({ message: `Статус уже изменили: сейчас «${SUPPLIER_STATUS_LABEL[now.status]}». Обновите страницу.` });
      }
      await this.audit.record(tx, admin.id, 'supplier.status', 'supplier', id, { from, to, ...(back ? {} : { reason }) });
    });
    await this.audit.applied('supplier.status');
    const s = await this.prisma.supplier.findUniqueOrThrow({ where: { id } });
    const why = to === 'active' ? '' : `Причина: ${reason}`;
    const lines = effects({ from, to }, s);
    const title = titleOf({ from, to });
    await this.notifications.tellOwners(
      id,
      'supplier.status_changed',
      { title, 'supplier.name': s.legalName, reason: why, effects: lines.join('\n'), cabinetUrl: to === 'blocked' ? '' : `${config.webOrigin}/supplier` },
      to === 'blocked' ? null : { title, body: [why && `${why.replace(/[.!?]$/, '')}.`, ...lines].filter(Boolean).join(' '), link: '/supplier' },
    );
    if (to === 'blocked') await this.tellSendBack(s);
    return this.card(id, admin);
  }

  /** Новые комиссия и НДС действуют для следующих заказов: оформленные хранят свои (Shipment, ShipmentItem) */
  async setTerms(id: string, { commissionPct, vatCode, was }: SupplierTermsInput, admin: User) {
    const next = { commissionBp: Math.round(commissionPct * 100), vatCode };
    const changes = termsChanges(was, next);
    await this.prisma.$transaction(async (tx) => {
      const u = await tx.supplier.updateMany({ where: { id, ...was }, data: next });
      if (!u.count) {
        if (!(await tx.supplier.count({ where: { id } }))) throw notFound();
        throw new ConflictException({ message: 'Условия уже изменил другой сотрудник. Обновите страницу.' });
      }
      if (changes.length) await this.audit.record(tx, admin.id, 'supplier.terms', 'supplier', id, { from: was, to: next });
    });
    if (changes.length) {
      const s = await this.prisma.supplier.findUniqueOrThrow({ where: { id } });
      const since = dateTimeRu(new Date());
      await this.notifications.tellOwners(
        id,
        'supplier.terms_changed',
        { 'supplier.name': s.legalName, changes: changes.join('\n'), since },
        { title: 'Изменились условия', body: `${changes.join('; ')}. Для заказов, оформленных после ${since} по Москве. В прежних заказах комиссия и НДС не меняются.`, link: '/supplier/settings' },
      );
    }
    return this.card(id, admin);
  }

  async setRequisites(id: string, input: SupplierRequisitesInput, admin: User) {
    const next = { ...input, kpp: input.kpp || null };
    const changed = await this.prisma
      .$transaction(async (tx) => {
        // Строка занята до конца: заказ, который оформляют прямо сейчас, не проскочит между проверкой и сменой ИНН
        await tx.$queryRaw`SELECT id FROM suppliers WHERE id = ${id}::uuid FOR UPDATE`;
        const s = await tx.supplier.findUnique({ where: { id }, include: { _count: { select: { shipments: true } } } });
        if (!s) throw notFound();
        const keys = (Object.keys(next) as RequisitesField[]).filter((k) => (s[k] ?? '') !== (next[k] ?? ''));
        if (!keys.length) return false;
        if (keys.includes('inn') && s._count.shipments) throw new ConflictException({ message: INN_LOCKED, errors: { inn: INN_LOCKED } });
        await tx.supplier.update({ where: { id }, data: next });
        const pick = (v: Record<RequisitesField, string | null>) => Object.fromEntries(keys.map((k) => [k, v[k]]));
        await this.audit.record(tx, admin.id, 'supplier.requisites', 'supplier', id, { from: pick(s), to: pick(next) });
        return true;
      })
      .catch((e: unknown) => {
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
        const message = `Поставщик с ИНН ${input.inn} уже подключён`;
        throw new ConflictException({ message, errors: { inn: message } });
      });
    // Название поставщика есть на страницах товаров и в отзывах
    if (changed) await this.audit.applied('supplier.requisites');
    return this.card(id, admin);
  }

  /** Приглашение живёт 7 дней; прежняя ссылка тоже действует до своего срока, а новый пароль гасит обе */
  async resendInvite(id: string, userId: string, admin: User) {
    const m = await this.prisma.supplierMember.findUnique({ where: { supplierId_userId: { supplierId: id, userId } }, include: { user: true, supplier: true } });
    if (!m) throw new NotFoundException({ message: 'Сотрудник не найден' });
    if (m.supplier.status === 'blocked') throw new BadRequestException({ message: 'Кабинет заблокирован: войти в него по приглашению нельзя' });
    if (m.user.blockedAt) throw new BadRequestException({ message: 'Этот пользователь заблокирован: войти по приглашению он не сможет' });
    if (accessOpen(m.user)) throw new BadRequestException({ message: 'Сотрудник уже задал пароль. Если забыл его, поможет «Забыли пароль» на странице входа.' });
    await this.limits.hit('supplier-invite', userId, 1, 60);
    await this.auth.sendSupplierInvite(m.user, m.supplier.legalName);
    await this.audit.log(admin.id, 'supplier.member.invite_resend', 'supplier', id, { email: m.user.email });
    return this.card(id, admin);
  }

  async resetCode(id: string, userId: string, admin: User) {
    if (!(await this.prisma.supplierMember.count({ where: { supplierId: id, userId } }))) throw new NotFoundException({ message: 'Сотрудник не найден' });
    await this.auth.resetTwofa(userId, admin, id);
    return this.card(id, admin);
  }
}
