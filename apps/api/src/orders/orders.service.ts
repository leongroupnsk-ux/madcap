import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { CANCELLABLE_SHIPMENT, OPEN_RETURN, UNDELIVERED_SHIPMENT, formatRub, returnUntil, type AddressInput, type CartLineInput, type CheckoutInput } from '@aesculap/shared';
import { Prisma, type Order, type Shipment, type ShipmentItem, type ShipmentStatus, type Supplier, type User } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { NotificationsService } from '../notifications/notifications.service';
import { retryDeadlock } from '../common/deadlock';
import { SettingsService } from '../common/settings.service';
import { MailTemplatesService } from '../common/mail-templates.service';
import { PrismaService } from '../common/prisma.service';
import { StockService } from '../common/stock.service';
import { StorageService } from '../common/storage.service';
import { config } from '../config';
import { parcelOf, DeliveryService } from '../delivery/delivery.service';
import { PAYMENTS_PROVIDER, type PaymentsProvider, type Receipt, type Transfer } from '../payments/payments.provider';
import { CartService, type CheckedLine } from './cart.service';
import { RestockService } from '../favorites/restock.service';
import { openPages } from '../storefront/catalog.service';
import { AlertService } from '../common/alert.service';
import { ExternalUnavailable, eachUntilOutage } from '../common/external';
import { OWN_REFUNDS, deliveryReturned, RefundsService, type RefundPlan } from './refunds.service';
import { OF_BLOCKED, OPEN_RETURNS, returnView } from './return-view';
import { paidLetter } from './buyer-letters';
import { ShipmentNewsService } from './shipment-news.service';
import { ShippingService } from './shipping.service';

const DAY = 86400000;
/** Платёжка молчит — неоплаченный заказ ждёт её ответа ещё столько, потом отменяется и освобождает товар */
const EXPIRE_GRACE_MS = 2 * 3600000;
/** Покупатель прочитает это в письме и в заказе */
const SALES_ENDED = 'Продавец прекратил продажи на площадке';
type FullShipment = Shipment & { items: ShipmentItem[]; supplier: Supplier };
type FullOrder = Order & { shipments: FullShipment[] };

const commissionOf = (goods: number, bp: number) => Math.round((goods * bp) / 10000);
/** Комиссия по позициям: у акционных — льготная ставка акции (ТЗ §7.7) */
const commissionOfLines = (lines: { price: number; qty: number; commissionBp: number }[]) => lines.reduce((s, l) => s + commissionOf(l.price * l.qty, l.commissionBp), 0);

const cartChanged = (lines: CheckedLine[]) =>
  new ConflictException({ message: `Изменилось наличие: ${lines.map((l) => l.product.title).join(', ')}. Обновите корзину.`, code: 'cart_changed' });

export function addressLine(a: AddressInput) {
  if (a.type === 'pvz') return `${a.city}, ${a.pvzAddress ?? a.pvzCode} (${a.pvzCode})`;
  return [a.city, a.street, a.flat && `кв./офис ${a.flat}`].filter(Boolean).join(', ');
}

/** Заказы покупателя (ТЗ §6.2–6.6): оформление, резерв, оплата по вебхуку, отмена и возвраты. */
@Injectable()
export class OrdersService {
  private readonly logger = new Logger('Orders');

  constructor(
    private readonly prisma: PrismaService,
    private readonly cart: CartService,
    private readonly delivery: DeliveryService,
    private readonly mail: MailTemplatesService,
    private readonly storage: StorageService,
    @Inject(PAYMENTS_PROVIDER) readonly payments: PaymentsProvider,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
    private readonly restock: RestockService,
    private readonly refunds: RefundsService,
    private readonly alerts: AlertService,
    private readonly stock: StockService,
    private readonly shipping: ShippingService,
    private readonly news: ShipmentNewsService,
  ) {}

  // ─── оформление ──────────────────────────────────────────────────────

  private group(lines: CheckedLine[]) {
    const groups = new Map<string, CheckedLine[]>();
    for (const l of lines) groups.set(l.supplier.id, [...(groups.get(l.supplier.id) ?? []), l]);
    return groups;
  }

  /** Варианты доставки для каждого поставщика в выбранный город (ТЗ §6.2). failed — СДЭК не ответил: это не «не доставляет» */
  async quote(lines: CartLineInput[], cityCode: number) {
    const checked = (await this.cart.check(lines)).filter((l) => l.available);
    const suppliers = await this.prisma.supplier.findMany({ where: { id: { in: checked.map((l) => l.supplier.id) } } });
    return Promise.all(
      [...this.group(checked)].map(async ([supplierId, items]) => {
        const s = suppliers.find((x) => x.id === supplierId)!;
        const parcel = parcelOf(items.map((i) => ({ ...i, qty: Math.min(i.qty, i.stock) })));
        const options = s.cdekCityCode ? await this.delivery.quote(s.cdekCityCode, cityCode, parcel).catch((e: Error) => (this.logger.warn(`расчёт доставки ${s.cdekCityCode} → ${cityCode}: ${e.message}`), null)) : [];
        if (!options) return { supplierId, options: [], failed: true };
        return { supplierId, options: options.map((o) => ({ ...o, periodMin: o.periodMin + s.shipDays, periodMax: o.periodMax + s.shipDays })), failed: false };
      }),
    );
  }

  /**
   * Оформление заказа. opts — для заказа, который менеджер собирает из премиум-заявки: корзину покупателя
   * не трогаем (заказ собран не из неё), срок оплаты длиннее (ссылка уходит письмом).
   */
  async create(user: User, lines: CartLineInput[], input: CheckoutInput, opts: { keepCart?: boolean; payMinutes?: number } = {}) {
    const checked = await this.cart.check(lines);
    if (!checked.length) throw new BadRequestException({ message: 'Корзина пуста' });
    const problems = checked.filter((l) => !l.available || l.qty > l.stock);
    if (problems.length) throw cartChanged(problems);
    const groups = this.group(checked);
    const suppliers = await this.prisma.supplier.findMany({ where: { id: { in: [...groups.keys()] } } });

    // Аварийный режим (сбой сплита ЮKassa): оплату принимает платформа, поставщикам — реестром (ТЗ §8)
    const settlement = await this.settings.payoutsMode();
    const plan: { supplier: Supplier; items: CheckedLine[]; address: AddressInput; tariffCode: number; price: number; periodMin: number; periodMax: number; transitDays: number; goods: number }[] = [];
    for (const [supplierId, items] of groups) {
      const supplier = suppliers.find((s) => s.id === supplierId)!;
      const address = input.delivery[supplierId];
      if (!address) throw new BadRequestException({ message: `Выберите доставку для отправления от «${supplier.legalName}»` });
      if (!supplier.cdekCityCode) throw new BadRequestException({ message: `Поставщик «${supplier.legalName}» не указал склад отгрузки` });
      if (this.payments.name === 'yookassa' && (settlement === 'split' ? !supplier.yookassaAccountId : !supplier.payoutAccount)) throw new BadRequestException({ message: `Поставщик «${supplier.legalName}» временно не принимает оплату` });
      if (address.type === 'pvz') address.pvzAddress = (await this.delivery.point(address.cityCode, address.city, address.pvzCode!)).address;
      const quotes = await this.delivery.quote(supplier.cdekCityCode, address.cityCode, parcelOf(items));
      const q = quotes.find((x) => x.type === address.type);
      if (!q) throw new BadRequestException({ message: `СДЭК не доставляет ${address.type === 'pvz' ? 'в пункт выдачи' : 'курьером'} в ${address.city}` });
      const goods = items.reduce((s, i) => s + i.price * i.qty, 0);
      plan.push({ supplier, items, address, tariffCode: q.tariffCode, price: q.price, periodMin: q.periodMin + supplier.shipDays, periodMax: q.periodMax + supplier.shipDays, transitDays: q.periodMax, goods });
    }

    const goodsTotal = plan.reduce((s, p) => s + p.goods, 0);
    const deliveryTotal = plan.reduce((s, p) => s + p.price, 0);
    const now = new Date();
    const payMinutes = opts.payMinutes ?? (await this.settings.get()).payMinutes;

    const order = await retryDeadlock(() => this.prisma.$transaction(async (tx) => {
      // Пока СДЭК считал доставку, поставщика могли остановить. Строки держим до конца: остановка либо уже видна здесь, либо
      // дождётся этого заказа, и он — текущий. Поставщики всегда первыми и по порядку: встречных ожиданий не возникает
      const working = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM suppliers WHERE id = ANY(${[...groups.keys()]}::uuid[]) AND status = 'active' ORDER BY id FOR SHARE`;
      const stopped = checked.filter((l) => !working.some((s) => s.id === l.supplier.id));
      if (stopped.length) throw cartChanged(stopped);
      // Резерв — сразу, условием «вещей хватает» (ТЗ §6.1)
      const missing = await this.stock.reserve(tx, checked);
      const short = missing && checked.find((l) => l.variantId === missing);
      if (short) throw new ConflictException({ message: `«${short.product.title}» (${short.size}) закончился. Обновите корзину.`, code: 'cart_changed' });
      const [{ nextval }] = await tx.$queryRaw<{ nextval: bigint }[]>`SELECT nextval('order_number_seq')`;
      return tx.order.create({
        data: {
          number: String(nextval),
          userId: user.id,
          goodsTotal,
          deliveryTotal,
          total: goodsTotal + deliveryTotal,
          recipientName: input.recipient.name,
          recipientPhone: input.recipient.phone,
          recipientEmail: input.recipient.email,
          expiresAt: new Date(now.getTime() + payMinutes * 60000),
          settlement,
          shipments: {
            create: plan.map((p, i) => ({
              no: i + 1,
              supplierId: p.supplier.id,
              deliveryType: p.address.type,
              tariffCode: p.tariffCode,
              cityCode: p.address.cityCode,
              address: addressLine(p.address),
              pvzCode: p.address.type === 'pvz' ? p.address.pvzCode : null,
              addressJson: p.address as unknown as Prisma.InputJsonValue,
              deliveryPrice: p.price,
              periodMin: p.periodMin,
              periodMax: p.periodMax,
              transitDays: p.transitDays,
              eta: new Date(now.getTime() + p.periodMax * DAY),
              goodsTotal: p.goods,
              commissionBp: p.supplier.commissionBp,
              commission: commissionOfLines(p.items),
              vatCode: p.supplier.vatCode,
              items: {
                create: p.items.map((l) => ({
                  variantId: l.variantId, productSlug: l.product.slug, title: l.product.title, brand: l.product.brand, sku: l.sku, size: l.size,
                  heightRange: l.heightRange, color: l.color, imageKey: l.product.imageKey, price: l.price, qty: l.qty, fromCapsule: l.fromCapsule, weightG: l.weightG ?? 400,
                  lengthMm: l.lengthMm ?? undefined, widthMm: l.widthMm ?? undefined, heightMm: l.heightMm ?? undefined,
                  commissionBp: l.commissionBp, promotionId: l.promotionId,
                })),
              },
              events: { create: { status: 'awaiting_payment', note: 'Заказ оформлен' } },
            })),
          },
        },
        include: { shipments: { include: { items: true, supplier: true } } },
      });
    }));

    if (input.saveAddresses) await this.saveAddresses(user.id, Object.values(input.delivery));
    await this.notifyZeroStock(checked.map((l) => l.variantId)).catch((e: Error) => this.logger.warn(`остаток 0: ${e.message}`));
    if (!user.phone) await this.prisma.user.update({ where: { id: user.id }, data: { phone: input.recipient.phone } });

    try {
      const confirmationUrl = await this.startPayment(order, order.id);
      // Только теперь: не создался платёж — заказ отменён, и корзина остаётся у покупателя. Убираем заказанное, а не всё:
      // пока создавался платёж, с телефона могли положить ещё одну вещь
      if (!opts.keepCart) await this.prisma.cartItem.deleteMany({ where: { userId: user.id, variantId: { in: checked.map((l) => l.variantId) } } }).catch((e: Error) => this.logger.warn(`корзина после заказа ${order.number}: ${e.message}`));
      return { number: order.number, confirmationUrl, id: order.id, expiresAt: order.expiresAt };
    } catch (e) {
      await this.cancelUnpaid(order.id, 'Платёж не создан');
      throw e;
    }
  }

  private async saveAddresses(userId: string, list: AddressInput[]) {
    const existing = await this.prisma.address.findMany({ where: { userId } });
    for (const a of list) {
      const dup = existing.some((e) => e.type === a.type && e.cityCode === a.cityCode && (a.type === 'pvz' ? e.pvzCode === a.pvzCode : e.street === a.street && (e.flat ?? '') === (a.flat ?? '')));
      if (!dup) existing.push(await this.prisma.address.create({ data: { userId, ...a } }));
    }
  }

  /** Остаток 0 у товара, который стоит в капсулах покупателей (ТЗ §7.9) */
  private async notifyZeroStock(variantIds: string[]) {
    const empty = await this.prisma.productVariant.findMany({
      where: { id: { in: variantIds }, available: 0, capsuleItems: { some: {} } },
      include: { product: true, _count: { select: { capsuleItems: true } } },
    });
    for (const v of empty) {
      await this.notifications.notify(v.product.supplierId, 'capsule_zero_stock', {
        title: `Закончился ${v.product.title}, ${v.size}`,
        body: `Вариант ${v.sku} стоит в капсулах покупателей: ${v._count.capsuleItems}. Пополните остаток, иначе капсулы подберут замену.`,
        link: `/supplier/products/${v.productId}`,
      });
    }
  }

  // ─── оплата ──────────────────────────────────────────────────────────

  /** Ставка НДС — та, что была при заказе: чек возврата и повторной оплаты не расходится с условиями продажи */
  private receipt(order: { recipientEmail: string; recipientPhone: string }, shipments: { no: number; deliveryPrice: number; vatCode: number | null; supplier: Supplier; items: { title: string; size: string; price: number; qty: number }[] }[], withDelivery = true): Receipt {
    return {
      customer: { email: order.recipientEmail, phone: order.recipientPhone },
      items: shipments.flatMap((s) => [
        ...s.items
          .filter((i) => i.qty > 0)
          .map((i) => ({ description: `${i.title}, ${i.size}`, quantity: i.qty, amount: i.price, vatCode: s.vatCode ?? s.supplier.vatCode, subject: 'commodity' as const, supplier: { name: s.supplier.legalName, inn: s.supplier.inn } })),
        ...(withDelivery && s.deliveryPrice > 0 ? [{ description: `Доставка СДЭК, отправление ${s.no}`, quantity: 1, amount: s.deliveryPrice, vatCode: 1, subject: 'service' as const }] : []),
      ]),
    };
  }

  private transfer(s: { supplier: Supplier; no: number; payoutAccountId: string | null }, goods: number, commission: number, orderNumber: string): Transfer {
    // Возврат — с магазина, которому заплатили: поставщик мог с тех пор сменить реквизиты
    return { accountId: s.payoutAccountId ?? s.supplier.yookassaAccountId ?? 'test-account', amount: goods, platformFee: commission, description: `Заказ ${orderNumber}, отправление ${s.no}` };
  }

  /** Платёж со сплитом по отправлениям; доставка остаётся платформе, которая платит СДЭК (ТЗ §10). */
  private async startPayment(order: FullOrder, idempotenceKey: string, attempt = 1): Promise<string | null> {
    const p = await this.payments.createPayment({
      idempotenceKey,
      amount: order.total,
      description: `Заказ № ${order.number}`,
      returnUrl: `${config.webOrigin}/orders/${order.number}/result`,
      metadata: { orderId: order.id, orderNumber: order.number },
      receipt: this.receipt(order, order.shipments),
      transfers: order.settlement === 'split' ? order.shipments.map((s) => this.transfer({ ...s, payoutAccountId: null }, s.goodsTotal, s.commission, order.number)) : [],
    });
    const saved = await this.prisma.$transaction(async (tx) => {
      // Пока платёжка отвечала, заказ могли оплатить в другой вкладке: его платёж не подменяем
      const u = await tx.order.updateMany({ where: { id: order.id, status: 'pending_payment', recipientEmail: order.recipientEmail }, data: { paymentId: p.id, paymentStatus: 'pending', confirmationUrl: p.confirmationUrl } });
      if (!u.count) return false;
      for (const s of order.shipments) await tx.shipment.update({ where: { id: s.id }, data: { payoutAccountId: order.settlement === 'split' ? s.supplier.yookassaAccountId : null } });
      return true;
    });
    if (saved) return p.confirmationUrl;
    const now = await this.prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: { status: true, recipientEmail: true, recipientPhone: true } });
    if (now.status !== 'pending_payment' || attempt > 2) throw new BadRequestException({ message: now.status === 'pending_payment' ? 'Не получилось начать оплату. Попробуйте ещё раз.' : 'Заказ уже оплачен или отменён' });
    // За это время поддержка исправила email: чек этого платежа ушёл бы на прежний адрес. Ссылку на него никто не видел — создаём новый
    return this.startPayment({ ...order, recipientEmail: now.recipientEmail, recipientPhone: now.recipientPhone }, randomUUID(), attempt + 1);
  }

  /** Повторная попытка оплаты — новый платёж с новым ключом идемпотентности. */
  async retryPayment(user: User, number: string) {
    const order = await this.full(user, number);
    if (order.status !== 'pending_payment') throw new BadRequestException({ message: 'Заказ уже оплачен или отменён' });
    if (order.expiresAt < new Date()) {
      await this.expire(order.id);
      throw new BadRequestException({ message: 'Время на оплату истекло, заказ отменён' });
    }
    if (order.paymentId) {
      const st = await this.payments.getPayment(order.paymentId);
      if (st.status === 'succeeded') {
        await this.handlePayment(order.paymentId);
        return { number, confirmationUrl: null };
      }
      if (st.status === 'pending' && order.confirmationUrl) return { number, confirmationUrl: order.confirmationUrl };
    }
    return { number, confirmationUrl: await this.startPayment(order, randomUUID()) };
  }

  /**
   * Уведомление о платеже. Статусу из тела вебхука не доверяем — перечитываем платёж
   * в платёжке; повторы безопасны (ТЗ §6.3).
   */
  async handlePayment(paymentId: string) {
    const state = await this.payments.getPayment(paymentId);
    const order =
      (await this.prisma.order.findUnique({ where: { paymentId }, include: { shipments: { include: { items: true, supplier: true } }, user: true } })) ??
      (state.metadata.orderId ? await this.prisma.order.findUnique({ where: { id: state.metadata.orderId }, include: { shipments: { include: { items: true, supplier: true } }, user: true } }) : null);
    if (!order) {
      this.logger.warn(`Платёж ${paymentId} без заказа`);
      return;
    }
    if (state.status === 'succeeded') {
      if (state.amount !== order.total) {
        // Платёж не на ту сумму заказ не оплачивает: деньги у нас, поэтому разбирается человек
        await this.alerts.send(
          `Платёж по заказу ${order.number} не на ту сумму`,
          `Платёж ${paymentId}: ${formatRub(state.amount)}, заказ: ${formatRub(order.total)}. Заказ не переведён в «оплачен». Проверьте платёж в кабинете ЮKassa.`,
        );
        return;
      }
      const now = new Date();
      const updated = await this.prisma.$transaction(async (tx) => {
        const r = await tx.order.updateMany({
          where: { id: order.id, status: 'pending_payment' },
          data: { status: 'paid', paymentStatus: 'succeeded', paymentId, paymentMethod: state.method, paidAt: now },
        });
        if (r.count === 0) return false;
        for (const s of order.shipments) {
          await tx.shipment.update({ where: { id: s.id }, data: { status: 'new', paidAt: now, events: { create: { status: 'new', note: 'Оплата получена' } } } });
          await tx.payout.create({ data: { shipmentId: s.id, supplierId: s.supplierId, kind: 'sale', amountGoods: s.goodsTotal, commission: s.commission, transferred: s.goodsTotal - s.commission, manual: order.settlement === 'registry' } });
        }
        return true;
      });
      if (updated) {
        await this.notifyPaid(order.id).catch((e: Error) => this.logger.error(`уведомления об оплате ${order.number}: ${e.message}`));
        return;
      }
      await this.refundExtra(order, paymentId);
      return;
    }
    if (state.status === 'canceled' && order.paymentId === paymentId && order.status === 'pending_payment') {
      await this.prisma.order.update({ where: { id: order.id }, data: { paymentStatus: 'canceled' } });
    }
  }

  /**
   * Оплата пришла после отмены или вторым платежом — деньги возвращаем целиком. По отправлениям: ЮKassa принимает
   * возврат сплит-платежа только отдельно для каждого магазина.
   */
  private async refundExtra(order: FullOrder, paymentId: string) {
    const ids = await this.prisma.$transaction(async (tx) => {
      await this.refunds.lockOrder(tx, order.id);
      const fresh = await tx.order.findUniqueOrThrow({ where: { id: order.id } });
      // Этим платежом заказ и оплачен. Отменён он позже — деньги вернула отмена отправлений
      if (fresh.paymentId === paymentId && fresh.paidAt) return [];
      if (fresh.status === 'pending_payment') return [];
      // Прежний вид записи: один возврат на весь платёж
      if (await tx.refund.findUnique({ where: { idempotenceKey: `dup:${paymentId}` } })) return [];
      const out: string[] = [];
      for (const s of order.shipments) {
        const plan = this.refundPlan({ ...s, order }, s.items.map((i) => ({ item: i, qty: i.qty })), true, 'Повторный или поздний платёж', `dup:${paymentId}:${s.no}`, paymentId);
        // Продажи по этому платежу не было — и в выплатах поставщика ничего не меняется
        if (plan.amount > 0) out.push((await this.refunds.plan(tx, { ...plan, payout: undefined })).id);
      }
      return out;
    });
    for (const id of ids) await this.refunds.send(id);
  }

  /**
   * Поставщикам — новый заказ, покупателю — письмо об оплате. Отметка ставится последней: сбой посередине —
   * и orders.sweep повторит всё. Письма уходят через очередь, поэтому лежащая почта поставщиков не задерживает.
   */
  async notifyPaid(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { shipments: { include: { items: true } } } });
    if (order.paidNotifiedAt) return;
    const { confirmHours } = await this.settings.get();
    for (const s of order.shipments) {
      if (s.status !== 'new') continue;
      await this.notifications.notify(s.supplierId, 'order_paid', {
        title: `Новый заказ № ${order.number}-${s.no}`,
        body: `Оплачено отправление на ${formatRub(s.goodsTotal)}: ${s.items.map((i) => `${i.title}, ${i.size} × ${i.qty}`).join('; ')}. Подтвердите его в течение ${confirmHours} ч.`,
        link: `/supplier/orders/${s.id}`,
      });
    }
    const letter = paidLetter(order);
    if (letter) await this.mail.later(letter.key, order.recipientEmail, letter.vars);
    await this.prisma.order.update({ where: { id: order.id }, data: { paidNotifiedAt: new Date() } });
  }

  // ─── отмены и возвраты денег ─────────────────────────────────────────

  /** Неоплаченный заказ: отмена и снятие резерва (ТЗ §6.3). */
  async cancelUnpaid(orderId: string, reason: string) {
    const released: ShipmentItem[] = [];
    const done = await this.prisma.$transaction(async (tx) => {
      const r = await tx.order.updateMany({ where: { id: orderId, status: 'pending_payment' }, data: { status: 'cancelled', cancelledAt: new Date(), cancelReason: reason } });
      if (r.count === 0) return false;
      const shipments = await tx.shipment.findMany({ where: { orderId }, include: { items: true } });
      for (const s of shipments) {
        await tx.shipment.update({ where: { id: s.id }, data: { status: 'cancelled', events: { create: { status: 'cancelled', note: reason, notifiedAt: new Date() } } } });
        released.push(...s.items);
      }
      // Одним списком: два отправления с общими вещами не должны брать строки в разном порядке
      await this.stock.release(tx, released);
      return true;
    });
    // Резерв вернулся на склад — вариант мог снова появиться в наличии
    if (done) await this.restock.check({ variantIds: released.map((i) => i.variantId) }).catch((e: Error) => this.logger.warn(`restock ${orderId}: ${e.message}`));
    return done;
  }

  /**
   * Перед отменой по таймеру сверяемся с платёжкой: вебхук мог потеряться. Платёжка не отвечает — не отменяем:
   * заказ может быть оплачен. Ждём её до двух часов, потом товар возвращается в продажу (поздняя оплата вернётся сама).
   */
  async expire(orderId: string, now = new Date(), reason = 'Не оплачен вовремя') {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order || order.status !== 'pending_payment') return;
    if (order.paymentId) {
      const st = await this.payments.getPayment(order.paymentId).catch((e) => {
        if (e instanceof ExternalUnavailable && now.getTime() - order.expiresAt.getTime() < EXPIRE_GRACE_MS) throw e;
        return null;
      });
      if (st?.status === 'succeeded' && st.amount === order.total) return this.handlePayment(order.paymentId);
    }
    await this.cancelUnpaid(orderId, reason);
  }

  /**
   * Отмена оплаченного отправления с возвратом денег сплит-платежа: товары — из перечисления поставщику,
   * доставка — из доли платформы (ТЗ §6.6, §7.5).
   */
  /**
   * force — отмена поддержкой уже принятого СДЭК отправления (возврат посылки СДЭК оформляется вручную).
   * handedOver — знал ли сотрудник, что посылка у СДЭК: без этого отмена означала бы не то, что он прочитал в окне.
   * outOfStock — позиции, которых у поставщика не оказалось: они снимаются с продажи.
   * also — запись в журнал: она появится вместе с отменой или не появится вовсе.
   */
  async cancelShipment(shipmentId: string, status: Extract<ShipmentStatus, 'cancelled' | 'rejected'>, reason: string, opts: { force?: boolean; handedOver?: boolean; onlyNew?: boolean; outOfStock?: string[]; also?: (tx: Prisma.TransactionClient) => Promise<void> } = {}) {
    const allowed = opts.force ? [...CANCELLABLE_SHIPMENT, 'handed_over', 'in_transit', 'ready_for_pickup', ...UNDELIVERED_SHIPMENT] : CANCELLABLE_SHIPMENT;
    const { orderId, ...known } = await this.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { orderId: true, status: true, cdekUuid: true, handedOverAt: true } });
    // Посылку могли уже сдать, а мы об этом ещё не знаем: вещь вернулась бы в продажу. СДЭК молчит — отменяем так
    if (known.status === 'packed' && known.cdekUuid) await this.shipping.sync(shipmentId).catch(() => undefined);
    // Статус, склад, решение о возврате и статус заказа — вместе: сбой не оставит отменённое отправление без возврата
    const { s, refundId, eventId } = await this.prisma.$transaction(async (tx) => {
      const refuse = (items: ShipmentItem[]) => this.stock.refuse(tx, items.filter((i) => opts.outOfStock?.includes(i.id)));
      await this.refunds.lockOrder(tx, orderId);
      // И само отправление: поставщик в этот момент может передавать его в СДЭК
      await tx.$queryRaw`SELECT id FROM shipments WHERE id = ${shipmentId}::uuid FOR UPDATE`;
      const s = await tx.shipment.findUniqueOrThrow({ where: { id: shipmentId }, include: { items: true, supplier: true, order: true, refunds: { where: OWN_REFUNDS } } });
      // Второй одновременный запрос: отправление уже отменено, возврат уже записан
      if (s.status === 'cancelled' || s.status === 'rejected') {
        if (opts.force) throw new BadRequestException({ message: 'Отправление уже отменено' });
        // Покупатель отменил заказ в тот же миг, но вещи у поставщика всё равно нет
        await refuse(s.items);
        return { s: null, refundId: null, eventId: null };
      }
      // Автоотмена шла по списку, а поставщик тем временем подтвердил заказ
      if (opts.onlyNew && s.status !== 'new') return { s: null, refundId: null, eventId: null };
      // Поддержка отменяла посылку, которая лежит у поставщика, а она уже едет к покупателю — это другое решение
      if (opts.force && s.handedOverAt && !(opts.handedOver ?? known.handedOverAt)) throw new ConflictException({ message: 'СДЭК только что принял эту посылку, накладную уже не удалить. Если отменить всё равно нужно, нажмите «Отменить» ещё раз и оформите возврат посылки в кабинете СДЭК.' });
      if (!allowed.includes(s.status)) throw new BadRequestException({ message: opts.force ? 'Доставленное отправление не отменить — оформите возврат' : 'Отправление уже передано в доставку' });
      if (s.order.status === 'pending_payment') throw new BadRequestException({ message: 'Заказ ещё не оплачен — он отменяется целиком' });
      await tx.shipment.update({ where: { id: s.id }, data: { status, ...(status === 'rejected' ? { rejectReason: reason } : {}) } });
      const event = await tx.shipmentEvent.create({ data: { shipmentId: s.id, status, note: reason } });
      // Принятое СДЭК едет обратно: в продажу его вернёт поставщик, когда получит. До приёмки посылка у поставщика
      if (!s.handedOverAt) await this.stock.release(tx, s.items);
      await refuse(s.items);
      // Деньги вернутся за всё отправление: открытая заявка на эти же вещи вернула бы их второй раз
      await tx.returnRequest.updateMany({ where: { shipmentId: s.id, status: { in: OPEN_RETURNS } }, data: { status: 'cancelled', decidedAt: new Date() } });
      // Доставку поддержка могла вернуть раньше частичным возвратом: второй раз её не возвращаем
      await this.refunds.settlePending(tx, s.id);
      const plan = this.refundPlan(s, s.items.filter((i) => i.qty > i.returnedQty).map((i) => ({ item: i, qty: i.qty - i.returnedQty })), !deliveryReturned(s.refunds), reason, `cancel:${s.id}`);
      const refundId = s.order.status === 'paid' && plan.amount > 0 ? (await this.refunds.plan(tx, plan)).id : null;
      const left = await tx.shipment.count({ where: { orderId, status: { notIn: ['cancelled', 'rejected'] } } });
      if (left === 0) await tx.order.update({ where: { id: orderId }, data: { status: 'cancelled', cancelledAt: new Date(), cancelReason: reason } });
      await opts.also?.(tx);
      return { s, refundId, eventId: event.id };
    });
    if (!s) return;
    // Автоотмена отправляет возвраты в конце, все вместе: молчащая платёжка не растянет её на полчаса
    if (refundId && !opts.onlyNew) await this.refunds.send(refundId).catch((e: Error) => this.logger.error(`возврат за ${s.order.number}-${s.no}: ${e.message}`));
    await this.restock.check({ variantIds: s.items.map((i) => i.variantId) }).catch((e: Error) => this.logger.warn(`restock ${s.id}: ${e.message}`));
    await this.shipping.dropCancelled(s.id);
    await this.news.announce(eventId);
  }

  /** Запрос возврата по отправлению: суммы, чей перевод уменьшается, чек и строка в выплатах поставщика */
  refundPlan(s: Shipment & { supplier: Supplier; order: Order }, lines: { item: ShipmentItem; qty: number }[], withDelivery: boolean, reason: string, key: string, paymentId = s.order.paymentId!): RefundPlan {
    const goods = lines.reduce((sum, l) => sum + l.item.price * l.qty, 0);
    const commission = commissionOfLines(lines.map((l) => ({ price: l.item.price, qty: l.qty, commissionBp: l.item.commissionBp })));
    const amount = goods + (withDelivery ? s.deliveryPrice : 0);
    return {
      key, orderId: s.orderId, shipmentId: s.id, amount, goodsAmount: goods, commission, reason,
      input: {
        paymentId,
        amount,
        description: `Заказ ${s.order.number}-${s.no}: ${reason}`,
        sources: s.order.settlement === 'split' && goods > 0 ? [this.transfer(s, goods, commission, s.order.number)] : [],
        receipt: this.receipt(s.order, [{ ...s, deliveryPrice: withDelivery ? s.deliveryPrice : 0, items: lines.map((l) => ({ ...l.item, qty: l.qty })) }]),
      },
      lines: lines.map((l) => ({ itemId: l.item.id, qty: l.qty })),
      ...(goods > 0 ? { payout: { shipmentId: s.id, supplierId: s.supplierId, amountGoods: -goods, commission: -commission, transferred: -(goods - commission), manual: s.order.settlement === 'registry' } } : {}),
    };
  }

  /** Отмена заказа покупателем: снимаются неотгруженные отправления. */
  async cancelByBuyer(user: User, number: string) {
    const order = await this.full(user, number);
    if (order.status === 'cancelled') throw new BadRequestException({ message: 'Заказ уже отменён' });
    if (order.status === 'pending_payment') {
      await this.cancelUnpaid(order.id, 'Отменён покупателем');
      return this.view(user, number);
    }
    const cancellable = order.shipments.filter((s) => CANCELLABLE_SHIPMENT.includes(s.status));
    if (!cancellable.length) throw new BadRequestException({ message: 'Посылки уже в доставке. Откажитесь от них при получении, и мы вернём деньги, или оформите возврат после' });
    // Одну из посылок СДЭК мог принять только что: остальные всё равно отменяем
    let done = 0;
    let late: BadRequestException | null = null;
    for (const s of cancellable) {
      await this.cancelShipment(s.id, 'cancelled', 'Отменён покупателем').then(
        () => done++,
        (e) => {
          if (!(e instanceof BadRequestException)) throw e;
          late = e;
        },
      );
    }
    if (!done && late) throw late;
    return this.view(user, number);
  }

  // ─── просмотр ────────────────────────────────────────────────────────

  private async full(user: User, number: string) {
    const order = await this.prisma.order.findFirst({
      where: { number, userId: user.id },
      include: { shipments: { include: { items: true, supplier: true, events: { orderBy: { at: 'asc' } }, returns: { orderBy: { createdAt: 'desc' } } }, orderBy: { no: 'asc' } }, refunds: true },
    });
    if (!order) throw new NotFoundException({ message: 'Заказ не найден' });
    return order;
  }

  async list(user: User) {
    const orders = await this.prisma.order.findMany({ where: { userId: user.id }, include: { shipments: true }, orderBy: { createdAt: 'desc' }, take: 50 });
    return orders.map((o) => ({
      number: o.number,
      createdAt: o.createdAt,
      status: o.status,
      total: o.total,
      shipments: o.shipments.length,
      delivery: [...new Set(o.shipments.map((s) => (s.deliveryType === 'pvz' ? 'ПВЗ СДЭК' : 'Курьер СДЭК')))].join(', '),
      shipmentStatuses: o.shipments.map((s) => s.status),
    }));
  }

  async view(user: User, number: string) {
    const o = await this.full(user, number);
    const open = await openPages(this.prisma, o.shipments.flatMap((s) => s.items.map((i) => i.productSlug)));
    const eta = o.shipments.filter((s) => !['cancelled', 'rejected', ...UNDELIVERED_SHIPMENT].includes(s.status)).map((s) => s.eta?.getTime() ?? 0);
    return {
      number: o.number,
      status: o.status,
      paymentStatus: o.paymentStatus,
      paymentMethod: o.paymentMethod,
      createdAt: o.createdAt,
      paidAt: o.paidAt,
      expiresAt: o.expiresAt,
      cancelReason: o.cancelReason,
      eta: eta.length ? new Date(Math.max(...eta)) : null,
      goodsTotal: o.goodsTotal,
      deliveryTotal: o.deliveryTotal,
      total: o.total,
      refunded: o.refunds.filter((r) => r.status === 'succeeded').reduce((s, r) => s + r.amount, 0),
      // Решение принято, деньги ещё не ушли
      refundPending: o.refunds.filter((r) => r.status === 'pending').reduce((s, r) => s + r.amount, 0),
      recipient: { name: o.recipientName, phone: o.recipientPhone, email: o.recipientEmail },
      canCancel: o.status === 'pending_payment' || o.shipments.some((s) => CANCELLABLE_SHIPMENT.includes(s.status) && s.status !== 'awaiting_payment'),
      shipments: o.shipments.map((s) => ({
        no: s.no,
        supplier: s.supplier.legalName,
        status: s.status,
        deliveryType: s.deliveryType,
        address: s.address,
        deliveryPrice: s.deliveryPrice,
        periodMin: s.periodMin,
        periodMax: s.periodMax,
        eta: s.eta,
        trackNo: s.trackNo,
        goodsTotal: s.goodsTotal,
        rejectReason: s.rejectReason,
        keepUntil: s.status === 'ready_for_pickup' ? s.keepUntil : null,
        // Последний день для «не подошла» и для брака; пусто — возврат сейчас не оформить
        returnUntil:
          s.status === 'delivered' && s.deliveredAt && s.items.some((i) => i.qty > i.returnedQty) && !s.returns.some((r) => OPEN_RETURN.includes(r.status)) && returnUntil(s.deliveredAt, 'defect') > new Date()
            ? { fit: returnUntil(s.deliveredAt, 'fit'), defect: returnUntil(s.deliveredAt, 'defect') }
            : null,
        returns: s.returns.map((r) => returnView(r, s)),
        events: s.events.map((e) => ({ status: e.status, note: e.note, at: e.at })),
        items: s.items.map((i) => ({
          id: i.id, variantId: i.variantId, slug: i.productSlug, onSite: open.has(i.productSlug ?? ''), title: i.title, brand: i.brand, size: i.size, heightRange: i.heightRange, color: i.color,
          price: i.price, qty: i.qty, returnedQty: i.returnedQty, image: this.storage.publicUrl(i.imageKey),
        })),
      })),
    };
  }

  // ─── фоновые проверки ────────────────────────────────────────────────

  /**
   * Раз в минуту: просроченные неоплаченные заказы и неподтверждённые за 48 ч отправления (ТЗ §6.3, §7.5). Заказы
   * заблокированного поставщика срока не ждут: отправить их некому. По условию, а не в момент блокировки: сбой посередине
   * или заказ, оплаченный секундой позже, подберёт следующий проход.
   */
  async sweep(now = new Date()) {
    const { confirmHours } = await this.settings.get();
    const expired = await this.prisma.order.findMany({ where: { status: 'pending_payment', OR: [{ expiresAt: { lt: now } }, { shipments: { some: OF_BLOCKED } }] }, select: { id: true, expiresAt: true }, take: 100 });
    await eachUntilOutage(expired, (o) => this.expire(o.id, now, o.expiresAt < now ? undefined : SALES_ENDED), (o, e) => this.logger.error(`expire ${o.id}: ${e.message}`));
    // Сбой между оплатой и уведомлениями: дошлём. Две минуты — чтобы не обогнать тот запрос, который шлёт их сейчас
    const silent = await this.prisma.order.findMany({
      where: { status: 'paid', paidNotifiedAt: null, paidAt: { lt: new Date(now.getTime() - 2 * 60000), gt: new Date(now.getTime() - 3 * DAY) } },
      select: { id: true },
      take: 100,
    });
    for (const o of silent) await this.notifyPaid(o.id).catch((e: Error) => this.logger.error(`уведомления об оплате ${o.id}: ${e.message}`));
    const stale = await this.prisma.shipment.findMany({
      where: { status: 'new', OR: [{ paidAt: { lt: new Date(now.getTime() - confirmHours * 3600000) } }, OF_BLOCKED] },
      select: { id: true, supplier: { select: { status: true } } },
      take: 100,
    });
    // За сутки без подтверждения — напоминание поставщику, один раз.
    const overdue = await this.prisma.shipment.findMany({
      where: { status: 'new', overdueNotifiedAt: null, paidAt: { lt: new Date(now.getTime() - 24 * 3600000), gt: new Date(now.getTime() - confirmHours * 3600000) } },
      include: { order: true },
      take: 100,
    });
    for (const s of overdue) {
      await this.prisma.shipment.update({ where: { id: s.id }, data: { overdueNotifiedAt: now } });
      await this.notifications.notify(s.supplierId, 'order_overdue', {
        title: `Заказ № ${s.order.number}-${s.no} ждёт подтверждения больше суток`,
        body: `Если не подтвердить его за ${confirmHours} ч с момента оплаты, заказ отменится и деньги вернутся покупателю.`,
        link: `/supplier/orders/${s.id}`,
      });
    }
    for (const s of stale) {
      const reason = s.supplier.status === 'blocked' ? SALES_ENDED : `Поставщик не подтвердил заказ за ${confirmHours} ч`;
      await this.cancelShipment(s.id, 'cancelled', reason, { onlyNew: true }).catch((e) => this.logger.error(`autocancel ${s.id}: ${e.message}`));
    }
    if (stale.length) await this.refunds.sweep().catch((e: Error) => this.logger.error(`возвраты после автоотмены: ${e.message}`));
    return { expired: expired.length, autoCancelled: stale.length, overdue: overdue.length };
  }
}
