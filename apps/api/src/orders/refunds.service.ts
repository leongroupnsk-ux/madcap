import { ConflictException, Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { formatRub } from '@aesculap/shared';
import { Prisma, type Refund, type ReturnStatus } from '@prisma/client';
import { AlertService } from '../common/alert.service';
import { ExternalRefused, ExternalUnavailable, OUTAGE_STREAK, reasonOf } from '../common/external';
import { JobsService } from '../common/jobs.service';
import { PrismaService } from '../common/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PAYMENTS_PROVIDER, type CreateRefund, type ListedRefund, type PaymentsProvider, type RefundState } from '../payments/payments.provider';
import { OPEN_RETURNS, returnTerms } from './return-view';
import { ShipmentNewsService } from './shipment-news.service';

const MIN = 60_000;
/** ЮKassa помнит ключ идемпотентности 24 часа; час — запас на расхождение часов и долгий запрос */
const KEY_TTL_MS = 23 * 60 * MIN;
/** Паузы между попытками, пока платёжка не отвечает. Первая длиннее самого запроса: он ждёт ответа до 20 секунд */
const RETRY_MIN = [2, 2, 5, 10, 30, 60];
/** Паузы после явного отказа: причину обычно устраняет человек */
const REFUSED_MIN = [60, 180, 360, 720, 1440];
/** На этой попытке (примерно через 20 минут) сообщаем дежурному, что возврат не проходит */
const ALERT_ATTEMPT = 5;
/** Коды, при которых запрос точно разобран и отклонён. 401 и 403 — неверный ключ магазина: сам возврат платёжка не смотрела */
const DEFINITE = [400, 404, 405, 415, 422];

/**
 * Возврат остановлен до решения сотрудника: в кабинете платёжки деньги по этому платежу возвращали другой суммой —
 * например, одной за два отправления. Свои ли это деньги, по списку не понять, а новый запрос мог бы вернуть их дважды.
 */
export const HELD = 'В кабинете ЮKassa по этому платежу уже есть возврат на другую сумму. Проверьте, не эти ли деньги он вернул';

type Line = { itemId: string; qty: number };
type PayoutRow = { shipmentId: string; supplierId: string; amountGoods: number; commission: number; transferred: number; manual: boolean };
/** Что лежит в refunds.request до завершения возврата */
type StoredRequest = {
  input: Omit<CreateRefund, 'idempotenceKey'>;
  /** Количество, зарезервированное к возврату: при отказе платёжки оно возвращается */
  lines: Line[];
  /** Строка «возврат» в выплатах поставщика, которую надо добавить, когда платёжка примет возврат */
  payout: PayoutRow | null;
  /** Заявка покупателя, которую закрыл этот возврат: при отказе она откроется на том же шаге, где была */
  returnId?: string;
  returnFrom?: ReturnStatus;
  /** Событие «деньги возвращаются» в истории: по нему письмо узнаёт сумму, а при отказе платёжки оно неправда */
  eventId?: string;
  /** Этот возврат закрыл вопрос о невручённой части посылки: при отказе платёжки он откроется снова */
  partial?: boolean;
  /** Возвраты из кабинета, о которых сотрудник сказал: они за другое */
  unrelated?: string[];
};

export type RefundPlan = {
  /** cancel:<отправление>, return:<заявка>, manual:<форма в админке>, dup:<платёж>:<номер отправления> */
  key: string;
  orderId: string;
  shipmentId: string;
  amount: number;
  goodsAmount: number;
  commission: number;
  reason: string;
  input: Omit<CreateRefund, 'idempotenceKey'>;
  lines?: Line[];
  payout?: PayoutRow;
  returnId?: string;
  returnFrom?: ReturnStatus;
  eventId?: string;
  partial?: boolean;
};

/** done — деньги возвращены или платёжка приняла возврат; waiting — будет повтор; refused — отказ, решение отменено */
export type RefundOutcome = { result: 'done' | 'waiting'; unavailable?: boolean } | { result: 'refused'; reason: string };

/** Возврат по решению человека (заявка, форма в админке) при отказе платёжки отменяется: его можно оформить заново */
const reversible = (key: string) => key.startsWith('manual:') || key.startsWith('return:');

/** Возвраты по самому отправлению: деньги за лишний платёж (dup) к его товарам и доставке не относятся */
export const OWN_REFUNDS = { status: { not: 'canceled' }, NOT: { idempotenceKey: { startsWith: 'dup:' } } } satisfies Prisma.RefundWhereInput;
/** Доставка уже возвращена: в одном из возвратов сумма больше стоимости товаров */
export const deliveryReturned = (refunds: { amount: number; goodsAmount: number }[]) => refunds.some((r) => r.amount > r.goodsAmount);
/** Что остаётся от запроса после успеха: состав и событие, без адреса и телефона покупателя */
const kept = (r: StoredRequest) => ({ lines: r.lines, ...(r.eventId ? { eventId: r.eventId } : {}) });
/** Что возвращали — из сохранённого запроса; у завершённого возврата остаётся только это */
export const refundLines = (r: { request: Prisma.JsonValue }) => (r.request as { lines?: Line[] } | null)?.lines ?? [];

/**
 * Возвраты денег. Решение «вернуть» записывается в той же транзакции, что и отмена отправления или одобрение заявки,
 * поэтому сбой после неё возврат не теряет. Отправка в платёжку повторяется с тем же ключом, пока та не ответит,
 * и дважды деньги не уходят: сутки повтор узнаёт сама ЮKassa, а позже мы сначала ищем возврат в её списке.
 */
@Injectable()
export class RefundsService implements OnApplicationBootstrap {
  private readonly logger = new Logger('Refunds');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PAYMENTS_PROVIDER) private readonly payments: PaymentsProvider,
    private readonly alerts: AlertService,
    private readonly jobs: JobsService,
    private readonly notifications: NotificationsService,
    private readonly news: ShipmentNewsService,
  ) {}

  async onApplicationBootstrap() {
    this.jobs.register('refunds.sweep', async () => void (await this.sweep()), { lane: 'orders' });
    await this.jobs.repeat('refunds.sweep', MIN);
  }

  /** Строка заказа на замке до конца транзакции: отмена, оплата и возвраты одного заказа идут по очереди */
  async lockOrder(tx: Prisma.TransactionClient, orderId: string) {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`;
  }

  /**
   * Записать решение о возврате — внутри транзакции, под lockOrder. Возврат с таким ключом уже есть — возвращается он,
   * второй не создаётся; отменённый из-за отказа платёжки открывается снова.
   */
  async plan(tx: Prisma.TransactionClient, p: RefundPlan): Promise<{ id: string; created: boolean }> {
    const existing = await tx.refund.findUnique({ where: { idempotenceKey: p.key } });
    if (existing && existing.status !== 'canceled') return { id: existing.id, created: false };
    // Отменить отправление уже нельзя, поэтому строка выплат пишется сразу: иначе в реестр попала бы продажа без возврата
    const payoutNow = p.payout && !reversible(p.key);
    if (payoutNow) await tx.payout.create({ data: { ...p.payout!, kind: 'refund' } });
    const request: StoredRequest = { input: p.input, lines: p.lines ?? [], payout: payoutNow ? null : (p.payout ?? null), ...(p.returnId ? { returnId: p.returnId } : {}), ...(p.returnFrom ? { returnFrom: p.returnFrom } : {}), ...(p.eventId ? { eventId: p.eventId } : {}), ...(p.partial ? { partial: true } : {}) };
    const data = {
      orderId: p.orderId, shipmentId: p.shipmentId, paymentId: p.input.paymentId, amount: p.amount, goodsAmount: p.goodsAmount, commission: p.commission,
      reason: p.reason, status: 'pending' as const, request: request as unknown as Prisma.InputJsonValue, nextAttemptAt: new Date(), lastError: null, attempts: 0, firstAttemptAt: null,
    };
    if (existing) return { id: (await tx.refund.update({ where: { id: existing.id }, data: { ...data, providerRefundId: null, generation: { increment: 1 } } })).id, created: true };
    return { id: (await tx.refund.create({ data: { ...data, idempotenceKey: p.key } })).id, created: true };
  }

  /**
   * Отправление отменяют, а частичный возврат по нему ещё не дошёл до платёжки. Теперь эти деньги покупателю положены
   * в любом случае, поэтому строка выплат пишется сразу, как у самой отмены. Внутри транзакции, под lockOrder.
   */
  async settlePending(tx: Prisma.TransactionClient, shipmentId: string) {
    for (const r of await tx.refund.findMany({ where: { shipmentId, status: 'pending' } })) {
      const request = r.request as unknown as StoredRequest | null;
      if (!request?.payout) continue;
      await tx.payout.create({ data: { ...request.payout, kind: 'refund' } });
      await tx.refund.update({ where: { id: r.id }, data: { request: { ...request, payout: null } as unknown as Prisma.InputJsonValue } });
    }
  }

  /** Ключ для платёжки: после явного отказа — новый, иначе она ответила бы прежним отказом */
  private providerKey(r: Refund) {
    return r.generation ? `${r.idempotenceKey}#${r.generation}` : r.idempotenceKey;
  }

  /**
   * Отправить возврат или перечитать итог принятого. Ошибок не бросает: чего не вышло сейчас, повторит refunds.sweep.
   * checked — сотрудник проверил кабинет: возврат на другую сумму там за другое, отправляем (см. HELD).
   */
  async send(id: string, checked = false): Promise<RefundOutcome> {
    const r = await this.prisma.refund.findUnique({ where: { id } });
    if (!r || r.status === 'succeeded') return { result: 'done' };
    if (r.status === 'canceled') return { result: 'refused', reason: r.lastError ?? 'Платёжный сервис отклонил возврат' };
    // Попытку берёт один: параллельный запрос увидит другое число попыток и уйдёт
    const now = new Date();
    const pause = RETRY_MIN[Math.min(r.attempts, RETRY_MIN.length - 1)] * MIN;
    const taken = await this.prisma.refund.updateMany({
      where: { id, status: 'pending', attempts: r.attempts, generation: r.generation },
      data: { attempts: { increment: 1 }, nextAttemptAt: new Date(now.getTime() + pause) },
    });
    if (!taken.count) return { result: 'waiting' };
    try {
      if (r.providerRefundId) return await this.record(r, await this.payments.getRefund(r.providerRefundId));
      const request = r.request as unknown as StoredRequest | null;
      const keyExpired = r.firstAttemptAt && now.getTime() - r.firstAttemptAt.getTime() > KEY_TTL_MS;
      // Пока возврат не проходил, деньги могли вернуть вручную в кабинете ЮKassa — новый запрос вернул бы их второй раз
      if (r.firstAttemptAt || r.generation > 0 || !request) {
        const sameKey = r.firstAttemptAt && !keyExpired && request;
        const looked = await this.lookup(r, request).catch((e) => {
          // Остановленный возврат без списка не отправляем и отметку не стираем: решает сотрудник
          if (r.lastError === HELD && !checked) return null;
          // Повтор с прежним ключом свой же возврат не удвоит и без списка
          if (sameKey) return { found: undefined, other: [] };
          throw e;
        });
        if (!looked) return { result: 'waiting', unavailable: true };
        const { found, other = [] } = looked;
        if (found) {
          const res = await this.record(r, found);
          if (!found.key) await this.guessed(r, found);
          return res;
        }
        if (other.length && request) {
          if (!checked) return await this.hold(r, other[0]);
          await this.setUnrelated(r, other.map((x) => x.id));
        }
      }
      if (!request) throw new Error('нет данных запроса — оформите возврат в кабинете ЮKassa');
      if (!r.firstAttemptAt || keyExpired || r.lastError === HELD) {
        // Пока мы искали, сотрудник мог отметить, что деньги уже вернули: тогда отправлять нечего
        const go = await this.prisma.refund.updateMany({ where: { id, status: 'pending', generation: r.generation, lastError: r.lastError }, data: { lastError: null, ...(!r.firstAttemptAt || keyExpired ? { firstAttemptAt: now } : {}) } });
        if (!go.count) return { result: 'waiting' };
      }
      return await this.record(r, await this.payments.createRefund({ ...request.input, idempotenceKey: this.providerKey(r) }));
    } catch (e) {
      const known = e instanceof ExternalRefused && !r.providerRefundId;
      // 401 и 403 доказывают отказ только на первой попытке: предыдущая с неясным итогом могла и пройти
      if (known && (DEFINITE.includes(e.httpStatus) || !r.firstAttemptAt)) return this.refused(r, e.detail);
      const reason = reasonOf(e);
      this.logger.warn(`возврат ${r.idempotenceKey}, попытка ${r.attempts + 1}: ${reason}`);
      await this.prisma.refund.update({ where: { id }, data: { lastError: reason.slice(0, 500) } });
      if (r.attempts + 1 === ALERT_ATTEMPT) await this.alert(r, `не проходит: ${reason}`, 'Повторы продолжаются раз в час с тем же ключом — второй раз деньги не уйдут. Проверьте кабинет ЮKassa.');
      return { result: 'waiting', unavailable: e instanceof ExternalUnavailable };
    }
  }

  /**
   * Возврат в списке платёжки: по нашей метке, а без неё — ничей возврат на ту же сумму, созданный после решения.
   * other — ничьи возвраты на другую сумму: возможно, в кабинете вернули и эти деньги, и что-то ещё.
   */
  private async lookup(r: Refund, request: StoredRequest | null): Promise<{ found?: ListedRefund; other?: ListedRefund[] }> {
    if (!r.paymentId) return {};
    // Отказ показать список — не отказ в возврате: итог прежней попытки остаётся неизвестным
    const list = await this.payments.listRefunds(r.paymentId).catch((e) => {
      throw new ExternalUnavailable('Платёжный сервис временно недоступен', `список возвратов не получен: ${reasonOf(e)}`);
    });
    const key = this.providerKey(r);
    const own = list.find((x) => x.key === key);
    if (own) return { found: own };
    const claimed = new Set((await this.prisma.refund.findMany({ where: { paymentId: r.paymentId, providerRefundId: { not: null } }, select: { providerRefundId: true } })).map((x) => x.providerRefundId));
    // Списанный с магазина другого поставщика — точно не наш
    const account = request?.input.sources[0]?.accountId;
    const free = list.filter((x) => !x.key && x.status !== 'canceled' && x.createdAt >= r.createdAt && !claimed.has(x.id) && !request?.unrelated?.includes(x.id) && (!account || !x.accounts.length || x.accounts.includes(account)));
    const found = free.find((x) => x.amount === r.amount);
    return found ? { found } : { other: free };
  }

  /** Возврат узнали только по сумме: за другие вещи на ту же сумму он выглядел бы так же, поэтому просим проверить */
  private async guessed(r: Refund, found: ListedRefund) {
    const number = await this.orderNumber(r);
    await this.alerts.send(
      `Возврат по заказу ${number} засчитан по кабинету ЮKassa (${r.id.slice(0, 8)})`,
      `Возврат ${formatRub(r.amount)} не проходил, а в кабинете нашёлся возврат ${found.id} на ту же сумму. Второй раз деньги не отправлены.\nПроверьте, что он за эти вещи. Если за другие — оформите возврат в карточке заказа.`,
      { event: 'order_problem', link: `/admin/orders/${number}` },
    );
  }

  private async hold(r: Refund, other: ListedRefund): Promise<RefundOutcome> {
    if (r.lastError !== HELD) {
      await this.prisma.refund.updateMany({ where: { id: r.id, status: 'pending', generation: r.generation }, data: { lastError: HELD } });
      await this.alert(r, `остановлен: в кабинете ЮKassa есть возврат ${other.id} на ${formatRub(other.amount)}.`, 'Проверьте, вернул ли он и эти деньги, и выберите в карточке заказа: «Деньги уже вернули» или «Отправить».', 'остановлен');
    }
    return { result: 'waiting' };
  }

  /** Запомнить решение сотрудника: иначе после первого же обрыва связи возврат остановился бы снова */
  private async setUnrelated(r: Refund, ids: string[]) {
    await this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, r.orderId);
      const request = (await tx.refund.findUniqueOrThrow({ where: { id: r.id } })).request as unknown as StoredRequest | null;
      if (request) await tx.refund.update({ where: { id: r.id }, data: { request: { ...request, unrelated: [...(request.unrelated ?? []), ...ids] } as unknown as Prisma.InputJsonValue } });
    });
  }

  /** Сотрудник проверил кабинет: деньги остановленного возврата уже вернулись там. Запроса в платёжку не будет. also — запись в журнал вместе с решением */
  async settledByHand(id: string, also: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
    const r = await this.prisma.refund.findUniqueOrThrow({ where: { id } });
    await this.prisma.$transaction(async (tx) => {
      await this.lockOrder(tx, r.orderId);
      const request = (await tx.refund.findUniqueOrThrow({ where: { id } })).request as unknown as StoredRequest | null;
      const done = await tx.refund.updateMany({
        where: { id, status: 'pending', lastError: HELD },
        data: { status: 'succeeded', lastError: null, nextAttemptAt: null, request: request ? (kept(request) as unknown as Prisma.InputJsonValue) : Prisma.DbNull },
      });
      if (!done.count) throw new ConflictException({ message: 'Состояние возврата изменилось — обновите страницу' });
      if (request?.payout) await tx.payout.create({ data: { ...request.payout, kind: 'refund' } });
      await also(tx);
    });
  }

  /** Платёжка ответила про возврат */
  private async record(r: Refund, state: RefundState): Promise<RefundOutcome> {
    if (state.status === 'canceled') return this.refused(r, `ЮKassa отменила возврат: ${state.cancelReason ?? 'причина не указана'}`);
    const succeeded = state.status === 'succeeded';
    await this.prisma.$transaction(async (tx) => {
      // Одновременный вебхук и опрос запишут итог (и строку выплат) один раз
      const request = await this.claim(tx, r);
      if (request === undefined) return;
      await tx.refund.update({
        where: { id: r.id },
        data: {
          providerRefundId: state.id, status: state.status, lastError: null,
          nextAttemptAt: succeeded ? null : new Date(Date.now() + 5 * MIN),
          // Принят, но деньги ещё не ушли: запрос храним до успеха — при отмене понадобится новая попытка. Потом нужен
          // только состав, без адреса и телефона покупателя
          request: !request ? Prisma.DbNull : ((succeeded ? kept(request) : { ...request, payout: null }) as unknown as Prisma.InputJsonValue),
        },
      });
      if (request?.payout) await tx.payout.create({ data: { ...request.payout, kind: 'refund' } });
    });
    return { result: 'done' };
  }

  /** Под замком заказа: возврат всё ещё в том виде, в каком мы его отправляли? Нет — undefined, итог уже записал другой. */
  private async claim(tx: Prisma.TransactionClient, r: Refund): Promise<StoredRequest | null | undefined> {
    await this.lockOrder(tx, r.orderId);
    const now = await tx.refund.findUnique({ where: { id: r.id } });
    if (now?.status !== 'pending' || now.generation !== r.generation || now.providerRefundId !== r.providerRefundId) return undefined;
    return now.request as unknown as StoredRequest | null;
  }

  /**
   * Явный отказ. Возврат за отменённое отправление пробуем дальше: эти деньги покупателю положены в любом случае.
   * Возврат по решению человека отменяем целиком — его можно оформить заново.
   */
  private async refused(r: Refund, reason: string): Promise<RefundOutcome> {
    const lastError = reason.slice(0, 500);
    this.logger.error(`возврат ${r.idempotenceKey} отклонён: ${reason}`);
    const byRequest = r.idempotenceKey.startsWith('return:');
    const after = await this.prisma.$transaction(async (tx) => {
      const request = await this.claim(tx, r);
      if (request === undefined) return null;
      const s = r.shipmentId ? await tx.shipment.findUnique({ where: { id: r.shipmentId }, include: { order: true } }) : null;
      const closed = s?.status === 'cancelled' || s?.status === 'rejected';
      const returnId = byRequest ? r.idempotenceKey.slice('return:'.length) : request?.returnId;
      // Покупатель успел подать новую заявку, а открытой бывает одна: прежнюю не вернуть на её шаг. Деньги по ней уже
      // решено отдать — пробуем дальше, как при отмене
      const another = returnId ? await tx.returnRequest.count({ where: { shipmentId: r.shipmentId!, status: { in: OPEN_RETURNS }, id: { not: returnId } } }) : 0;
      if (request && (closed || another || !reversible(r.idempotenceKey))) {
        const pause = REFUSED_MIN[Math.min(r.generation, REFUSED_MIN.length - 1)] * MIN;
        await tx.refund.update({
          where: { id: r.id },
          data: { generation: { increment: 1 }, providerRefundId: null, firstAttemptAt: null, lastError, nextAttemptAt: new Date(Date.now() + pause) },
        });
        return { again: true, reopened: false, eventId: null, supplierId: null, number: '' };
      }
      await tx.refund.update({ where: { id: r.id }, data: { status: 'canceled', providerRefundId: null, nextAttemptAt: null, lastError, request: Prisma.DbNull } });
      for (const l of request?.lines ?? []) await tx.shipmentItem.update({ where: { id: l.itemId }, data: { returnedQty: { decrement: l.qty } } });
      // Возврат сначала приняли, а потом отменили: строка «возврат» в выплатах уже есть — добавляем обратную. Записав её,
      // payout в запросе обнуляют; номер возврата у платёжки мог стереться, если между приёмом и отказом были повторы
      if ((r.providerRefundId || request?.payout === null) && s && r.goodsAmount > 0 && reversible(r.idempotenceKey)) {
        await tx.payout.create({ data: { shipmentId: s.id, supplierId: s.supplierId, kind: 'refund', amountGoods: r.goodsAmount, commission: r.commission, transferred: r.goodsAmount - r.commission, manual: s.order.settlement === 'registry' } });
      }
      const told = await this.dropEvent(tx, request?.eventId);
      if (s && request?.partial) await this.settlePartial(tx, s.id, false);
      if (returnId) await this.reopenReturn(tx, returnId, request?.returnFrom ?? (byRequest ? 'received' : 'requested'));
      if (s) await this.syncOpenReturn(tx, s.id);
      const event = s && (returnId || told) ? await tx.shipmentEvent.create({ data: { shipmentId: s.id, returnId, status: returnId ? 'return_reopened' : 'refund_refused', note: 'Платёжный сервис отклонил возврат денег', notifiedAt: told ? null : new Date() } }) : null;
      return { again: false, reopened: Boolean(returnId), eventId: told ? event?.id : null, supplierId: s?.supplierId ?? null, number: s ? `${s.order.number}-${s.no}` : '' };
    });
    if (!after) return { result: 'waiting' };
    if (after.again) {
      await this.alert(r, `отклонён: ${reason}`, 'Покупателю деньги не вернулись. Устраните причину в кабинете ЮKassa: попытка повторится сама, сразу — кнопкой «Повторить» в карточке заказа.');
      return { result: 'waiting' };
    }
    await this.news.announce(after.eventId);
    // Первая попытка из админки идёт при сотруднике — он видит отказ на экране. Остальные отказы заметить некому
    if (byRequest) {
      await this.alert(r, `отклонён: ${reason}`, 'Деньги покупателю не ушли, его заявка снова открыта. Если оформить возврат в карточке заказа, заявка закроется.');
    } else if (r.attempts > 0) {
      await this.alert(r, `отклонён: ${reason}`, 'Возврат отменён, деньги покупателю не ушли. Оформите его заново в карточке заказа.');
    }
    // Без заявки поставщику писали, только если возврат его касался: вещи, а не одна доставка
    if (after.supplierId && (after.reopened ? r.attempts > 0 : after.eventId && r.goodsAmount > 0)) {
      await this.notifications
        .notify(after.supplierId, 'return', {
          title: `Возврат по заказу № ${after.number} не прошёл`,
          body: after.reopened
            ? 'Платёжный сервис отклонил возврат денег. Заявка покупателя снова открыта, поддержка уже знает.'
            : 'Платёжный сервис отклонил возврат денег, из ваших выплат ничего не удержано. Если поддержка оформит возврат заново, мы сообщим.',
          link: `/supplier/orders/${r.shipmentId}`,
        })
        .catch((e: Error) => this.logger.error(`уведомление о возврате ${r.idempotenceKey}: ${e.message}`));
    }
    return { result: 'refused', reason };
  }

  /** «Деньги возвращаются» оказалось неправдой. Не успели сказать — событие исчезает; true — покупателю уже написали */
  private async dropEvent(tx: Prisma.TransactionClient, id?: string): Promise<boolean> {
    if (!id) return false;
    const gone = await tx.shipmentEvent.deleteMany({ where: { id, notifiedAt: null } });
    // Об отклонённой заявке, за вещи из которой возвращали деньги, событие больше не говорит: денег не было
    if (!gone.count) await tx.shipmentEvent.updateMany({ where: { id, status: 'refund_manual' }, data: { returnId: null } });
    return gone.count === 0;
  }

  /** Заявка снова открыта на том же шаге. «Отправлять не нужно» решали вместе с деньгами: способ ещё предстоит выбрать */
  private async reopenReturn(tx: Prisma.TransactionClient, id: string, from: ReturnStatus) {
    const { method } = await tx.returnRequest.findUniqueOrThrow({ where: { id }, select: { method: true } });
    await tx.returnRequest.update({ where: { id }, data: { status: from, decidedAt: null, ...(method === 'keep' ? { method: null, address: null, note: null, approvedAt: null } : {}) } });
  }

  /** Сумма открытой заявки после возврата из карточки заказа или его отказа: доставку могли вернуть отдельно */
  async syncOpenReturn(tx: Prisma.TransactionClient, shipmentId: string) {
    const rr = await tx.returnRequest.findFirst({ where: { shipmentId, status: { in: OPEN_RETURNS } }, include: { shipment: { include: { items: true, refunds: { where: OWN_REFUNDS } } } } });
    if (rr) await tx.returnRequest.update({ where: { id: rr.id }, data: returnTerms(rr, rr.shipment.items, deliveryReturned(rr.shipment.refunds)) });
  }

  /** Поддержка решила, что с деньгами за невручённую часть посылки; done = false — снова открыть вопрос. true — что-то изменилось */
  async settlePartial(tx: Prisma.TransactionClient, shipmentId: string, done = true) {
    return (await tx.shipmentEvent.updateMany({ where: { shipmentId, status: 'delivered_partial', bySupport: !done }, data: { bySupport: done } })).count > 0;
  }

  private async orderNumber(r: Refund) {
    return (await this.prisma.order.findUnique({ where: { id: r.orderId }, select: { number: true } }))?.number ?? r.orderId;
  }

  private async alert(r: Refund, what: string, hint: string, state = 'не прошёл') {
    const number = await this.orderNumber(r);
    // Номер возврата — в теме: одинаковые темы дежурному не повторяются, а возвратов у заказа бывает несколько
    // Причину не пересказываем: в ней бывают слова покупателя
    await this.alerts.send(`Возврат по заказу ${number} ${state} (${r.id.slice(0, 8)})`, `Возврат ${formatRub(r.amount)} ${what}\n${hint}`, { event: 'order_problem', link: `/admin/orders/${number}` });
  }

  /** Раз в минуту: отправить ждущие возвраты и перечитать принятые */
  async sweep(now = new Date()) {
    const due = await this.prisma.refund.findMany({ where: { status: 'pending', nextAttemptAt: { lte: now } }, orderBy: { nextAttemptAt: 'asc' }, select: { id: true }, take: 50 });
    let down = 0;
    let done = 0;
    for (const { id } of due) {
      const r = await this.send(id).catch((e: Error): RefundOutcome => (this.logger.error(`возврат ${id}: ${e.message}`), { result: 'waiting' }));
      if (r.result === 'done') done++;
      down = r.result === 'waiting' && r.unavailable ? down + 1 : 0;
      if (down >= OUTAGE_STREAK) break;
    }
    return { due: due.length, done };
  }

  /** Уведомление платёжки о возврате. Статусу из тела не верим — перечитываем. */
  async onWebhook(providerRefundId: string) {
    const r = await this.prisma.refund.findUnique({ where: { providerRefundId } });
    // Возврат из кабинета ЮKassa или ответ на создание ещё не записан: его итог узнает опрос, расхождение — сверка
    if (r?.status === 'pending') await this.send(r.id);
  }
}
