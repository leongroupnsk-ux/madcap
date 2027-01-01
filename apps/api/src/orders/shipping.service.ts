import { BadGatewayException, ConflictException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { SHIPMENT_FLOW, UNDELIVERED_SHIPMENT, dateRu, shipReminderAt } from '@aesculap/shared';
import type { Order, Prisma, Shipment, ShipmentItem, ShipmentStatus, Supplier } from '@prisma/client';
import { AlertService } from '../common/alert.service';
import { ExternalRefused, ExternalUnavailable, OUTAGE_STREAK, eachUntilOutage } from '../common/external';
import { JobsService } from '../common/jobs.service';
import { PrismaService } from '../common/prisma.service';
import { StockService } from '../common/stock.service';
import { config } from '../config';
import { readCdekStatus } from '../delivery/cdek-statuses';
import type { DeliveryDestination, DeliveryOrderState } from '../delivery/delivery.provider';
import { DeliveryService, parcelOf } from '../delivery/delivery.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ShipmentNewsService } from './shipment-news.service';

const HOUR = 3_600_000;
/** Создание заказа в СДЭК занимает до минуты: авторизация, поиск, запрос. Дольше — запрос оборвался вместе с сервером */
const WAYBILL_BUSY_MS = 90_000;
/** Отметка «запрос уже был»: создать можно сразу, но сначала поискать прежний заказ по номеру */
const SEARCH_FIRST = new Date(0);
const CLOSED: ShipmentStatus[] = ['cancelled', 'rejected'];
/** Столько после отмены следим, не сдали ли посылку всё равно, и повторяем удаление заказа в СДЭК */
const WATCH_CANCELLED_MS = 14 * 24 * HOUR;
/** Обратная дорога и претензия бывают долгими: столько следим за посылкой отменённого заказа, которую СДЭК уже принял */
const WATCH_SENT_MS = 90 * 24 * HOUR;
/** СДЭК молчит — отправление с накладной столько не считаем просроченным: посылку могли сдать */
const OVERDUE_DOUBT_MS = 3 * HOUR;
/** Чем закончилась посылка отменённого заказа или невручённая часть. Утеря — не навсегда: СДЭК иногда находит посылку */
const ENDED = ['returned', 'delivered_anyway'];
const PARTIAL_NOTE = 'Остальное едет обратно к поставщику';
const CDEK_ADDRESS_MAX = 255;
/** Удаление заказа в СДЭК: около получаса повторов, дальше его доделает ежечасный опрос */
const REMOVE = { attempts: 5, backoffMs: 60_000 };

const rank = (s: string) => SHIPMENT_FLOW.indexOf(s as (typeof SHIPMENT_FLOW)[number]);
const undelivered = (s: string) => UNDELIVERED_SHIPMENT.includes(s);

/**
 * Верить ли новому статусу СДЭК. По дороге к покупателю — только вперёд; «не вручён» и «утерян» возможны с любого шага.
 * СДЭК иногда отзывает их: тогда посылка возвращается на прежний путь. Вернувшуюся поставщику уже ничто не меняет.
 */
function canMove(from: ShipmentStatus, to: ShipmentStatus) {
  if (from === to || from === 'returned' || (rank(from) < rank('packed') && !undelivered(from))) return false;
  if (undelivered(to)) return true;
  if (undelivered(from)) return rank(to) > rank('handed_over');
  return rank(to) > rank(from);
}

/** Отправление в сигнале поддержке: чьё, как позвонить, что открыть */
const forSupport = (s: { no: number; order: { number: string }; supplier: Supplier; shipBy?: Date | null }) => {
  const by = `${s.supplier.legalName}${s.supplier.status === 'blocked' ? ' (заблокирован)' : ''}${s.supplier.contactPhone ? `, ${s.supplier.contactPhone}` : ''}`;
  return `${s.order.number}-${s.no}: ${by}${s.shipBy ? `, срок ${dateRu(s.shipBy, {})}` : ''}`;
};
/** Номер заказа или отправления («100123-1») — письмо ведёт в карточку заказа */
const problem = (number: string) => ({ event: 'order_problem' as const, link: `/admin/orders/${number.replace(/-\d+$/, '')}` });
/** Один заказ — письмо ведёт сразу в него; у нескольких ссылка при каждом, а общая — на «Требуют внимания» */
const listed = (rows: Parameters<typeof forSupport>[0][]) =>
  rows.length === 1
    ? { text: forSupport(rows[0]!), staff: problem(rows[0]!.order.number) }
    : { text: rows.map((s) => `${forSupport(s)}\n${config.webOrigin}/admin/orders/${s.order.number}`).join('\n'), staff: { event: 'order_problem' as const, link: '/admin/orders?status=problem' } };
const andMore = (rows: { no: number; order: { number: string } }[]) => `${rows[0].order.number}-${rows[0].no}${rows.length > 1 ? ` и ещё ${rows.length - 1}` : ''}`;

type WithOrder = Shipment & { items: ShipmentItem[]; order: Order; supplier: Supplier };
type Address = { street?: string; flat?: string; entrance?: string; floor?: string; intercom?: string; comment?: string };

/** Как попасть к покупателю: «подъезд 2, этаж 5, домофон 45К» */
export const entranceLine = (a: Address) => [a.entrance && `подъезд ${a.entrance}`, a.floor && `этаж ${a.floor}`, a.intercom && `домофон ${a.intercom}`].filter(Boolean).join(', ');

/**
 * Адрес курьеру. Отдельных полей для подъезда и домофона у СДЭК нет: они идут в строку адреса, её курьер видит всегда.
 * Не поместились — в комментарий.
 */
export function courierAddress(a: Address): { address: string; comment?: string } {
  const place = [a.street, a.flat && `кв. ${a.flat}`].filter(Boolean).join(', ');
  const enter = entranceLine(a);
  const all = [place, enter].filter(Boolean).join(', ');
  const fits = all.length <= CDEK_ADDRESS_MAX;
  return { address: fits ? all : place, comment: [!fits && enter, a.comment].filter(Boolean).join('. ') || undefined };
}

type Recipient = Pick<Order, 'recipientName' | 'recipientPhone' | 'recipientEmail'>;
/** Кому и куда везёт СДЭК: в новой накладной и при правке прежней — одинаково */
export function destinationOf(s: Pick<Shipment, 'deliveryType' | 'cityCode' | 'pvzCode' | 'addressJson'>, r: Recipient): DeliveryDestination {
  const door = s.deliveryType === 'courier' ? courierAddress((s.addressJson ?? {}) as Address) : null;
  return {
    to: { type: s.deliveryType, cityCode: s.cityCode, pvzCode: s.pvzCode, address: door?.address },
    comment: door?.comment,
    recipient: { name: r.recipientName, phone: r.recipientPhone, email: r.recipientEmail },
  };
}

/** Накладную прямо сейчас создают: данные для неё уже могли уйти в СДЭК */
export const waybillBusy = (s: Pick<Shipment, 'cdekUuid' | 'waybillAskedAt'>) => !s.cdekUuid && s.waybillAskedAt !== null && Date.now() - s.waybillAskedAt.getTime() < WAYBILL_BUSY_MS;

/** Посылка: заказ в СДЭК, его статусы, удаление при отмене и сроки отгрузки (ТЗ §10). */
@Injectable()
export class ShippingService implements OnModuleInit {
  private readonly logger = new Logger('Shipping');

  constructor(
    private readonly prisma: PrismaService,
    private readonly delivery: DeliveryService,
    private readonly stock: StockService,
    private readonly news: ShipmentNewsService,
    private readonly notifications: NotificationsService,
    private readonly alerts: AlertService,
    private readonly jobs: JobsService,
  ) {}

  onModuleInit() {
    this.jobs.register('delivery.remove', (d: { id: string }, run) =>
      this.removeCancelled(d.id).catch((e: Error) => {
        if (!run.last) throw e;
        this.logger.warn(`удаление накладной ${d.id} отложено до опроса: ${e.message}`);
      }),
    );
  }

  // ─── накладная ───────────────────────────────────────────────────────

  /** Накладная СДЭК. Отправление остаётся «упаковано», пока СДЭК не примет посылку: коробка может ждать на складе и неделю */
  async waybill(s: WithOrder) {
    const uuid = s.cdekUuid ?? (await this.createCdekOrder(s));
    // Проверка в СДЭК идёт после создания. Не дождались или связь пропала — заказ создан, его статус дочитает опрос
    const check = await this.delivery.provider.checkOrder(uuid).catch((e: Error) => {
      this.logger.warn(`проверка накладной ${s.id}: ${e.message}`);
      return { state: 'pending' as const };
    });
    if (check.state === 'invalid') {
      await this.dropWaybill(s.id, uuid, `СДЭК отклонил накладную: ${check.reason}`);
      throw new BadGatewayException({ message: `СДЭК отклонил заказ: ${check.reason}` });
    }
    await this.sync(s.id).catch(() => undefined);
  }

  /**
   * Заказ в СДЭК ровно один. Идентификатор сохраняется сразу после ответа; ответ не дошёл — следующая попытка сначала
   * ищет заказ по нашему номеру. Второй одновременный запрос получает отказ, пока первый не закончился.
   */
  private async createCdekOrder(known: WithOrder): Promise<string> {
    const provider = this.delivery.provider;
    const now = new Date();
    // Прежняя отметка — в условии: из двух одновременных запросов дальше пройдёт один
    const taken = waybillBusy(known) ? { count: 0 } : await this.prisma.shipment.updateMany({ where: { id: known.id, status: 'packed', cdekUuid: null, waybillAskedAt: known.waybillAskedAt }, data: { waybillAskedAt: now } });
    if (!taken.count) throw new ConflictException({ message: 'Накладная уже создаётся — обновите страницу через минуту' });
    const number = `${known.order.number}-${known.no}`;
    let uuid: string | null = null;
    let asked = false;
    try {
      // Заново, после отметки: пока поставщик смотрел на заказ, поддержка могла изменить получателя. Дальше отметка правок не пустит
      const s = await this.prisma.shipment.findUniqueOrThrow({ where: { id: known.id }, include: { items: true, order: true, supplier: true } });
      if (known.waybillAskedAt) uuid = await provider.findOrder(number);
      if (uuid) await this.renewFound(s, uuid);
      else {
        asked = true;
        uuid = (
          await provider.createOrder({
            number,
            tariffCode: s.tariffCode,
            shipmentPoint: s.supplier.cdekShipmentPoint ?? '',
            ...destinationOf(s, s.order),
            seller: { name: s.supplier.legalName, inn: s.supplier.inn, phone: s.supplier.contactPhone ?? '' },
            parcel: parcelOf(s.items),
            items: s.items.map((i) => ({ name: `${i.title}, ${i.size}`, sku: i.sku, price: i.price, qty: i.qty, weightG: i.weightG })),
          })
        ).uuid;
      }
    } catch (e) {
      // Нет ответа на создание — заказ мог появиться в СДЭК не сразу: отметка держит повтор полторы минуты, потом ищем
      // его по номеру. Явный отказ — заказа нет, поправить данные и повторить можно тут же
      const unknown = asked && !(e instanceof ExternalRefused);
      const free = unknown ? now : asked && !known.waybillAskedAt ? null : SEARCH_FIRST;
      await this.prisma.shipment.updateMany({ where: { id: known.id, cdekUuid: null }, data: { waybillAskedAt: free } });
      throw e;
    }
    await this.prisma.shipment.update({ where: { id: known.id }, data: { cdekUuid: uuid, cdekStatus: null, events: { create: { status: 'waybill', note: 'Создана накладная СДЭК' } } } });
    // Пока СДЭК отвечал, заказ отменили: накладной ещё не было, и отмена её не удалила
    await this.dropCancelled(known.id);
    return uuid;
  }

  /** Нашли заказ, ответ о котором когда-то не дошёл. Если получателя с тех пор меняли, в СДЭК остались прежние данные */
  private async renewFound(s: WithOrder, uuid: string) {
    if (!(await this.prisma.shipmentEvent.count({ where: { shipmentId: s.id, status: 'recipient_changed' } }))) return;
    const r = await this.delivery.provider.updateOrder(uuid, destinationOf(s, s.order));
    if (r.state === 'pending') throw new ConflictException({ message: 'СДЭК ещё проверяет новые данные получателя. Повторите через минуту' });
    if (r.state === 'invalid') throw new BadGatewayException({ message: `СДЭК не принял новые данные получателя: ${r.reason}` });
    if (r.state === 'moved') throw new BadGatewayException({ message: 'Пункт выдачи из заказа не может принять эту посылку. Напишите в поддержку: она выберет с покупателем другой' });
  }

  /** Накладной больше нет: отправление ждёт новой */
  private async dropWaybill(shipmentId: string, uuid: string, note: string) {
    return this.prisma.$transaction(async (tx) => {
      const r = await tx.shipment.updateMany({ where: { id: shipmentId, cdekUuid: uuid, status: 'packed' }, data: { cdekUuid: null, trackNo: null, cdekStatus: null, waybillAskedAt: SEARCH_FIRST } });
      if (r.count) await tx.shipmentEvent.create({ data: { shipmentId, status: 'waybill_dropped', note } });
      return r.count > 0;
    });
  }

  // ─── отмена ──────────────────────────────────────────────────────────

  /** Отправление отменено: заказ в СДЭК удаляется следом, покупатель этого не ждёт */
  async dropCancelled(shipmentId: string) {
    const s = await this.prisma.shipment.findUnique({ where: { id: shipmentId }, select: { status: true, cdekUuid: true, handedOverAt: true, cdekRemovedAt: true } });
    if (!s?.cdekUuid || !CLOSED.includes(s.status) || s.handedOverAt || s.cdekRemovedAt) return;
    await this.jobs.enqueue('delivery.remove', { id: shipmentId }, REMOVE).catch((e: Error) => this.logger.warn(`удаление накладной ${shipmentId} отложено до опроса: ${e.message}`));
  }

  private async removeCancelled(shipmentId: string) {
    const s = await this.prisma.shipment.findUnique({ where: { id: shipmentId } });
    if (!s?.cdekUuid || !CLOSED.includes(s.status) || s.handedOverAt || s.cdekRemovedAt) return;
    const res = await this.delivery.provider.deleteOrder(s.cdekUuid);
    if (res === 'removed') await this.prisma.shipment.update({ where: { id: s.id }, data: { cdekRemovedAt: new Date() } });
    // Удалить нельзя, когда посылку уже приняли: статус расскажет остальное
    else if (res === 'taken') await this.readStatus(s);
  }

  // ─── статусы ─────────────────────────────────────────────────────────

  /** Перечитать заказ в СДЭК: трек-номер, движение посылки, событие в историю */
  async sync(shipmentId: string) {
    const s = await this.prisma.shipment.findUnique({ where: { id: shipmentId } });
    if (s?.cdekUuid) await this.readStatus(s);
  }

  /** Всё, что опрос делает с одной посылкой: статус, а у отменённой — ещё и удаление накладной, если оно не дошло. Принятую sync уже отметил, её удалять поздно */
  async refresh(shipmentId: string) {
    await this.sync(shipmentId);
    await this.removeCancelled(shipmentId);
  }

  private async readStatus(s: Shipment) {
    const st = await this.delivery.provider.getOrder(s.cdekUuid!);
    // Время ставит СДЭК; будущее или раньше самого заказа — его часы врут
    const at = st.acceptedAt && st.acceptedAt > s.createdAt && st.acceptedAt < new Date() ? st.acceptedAt : new Date();
    if (st.unknown && st.statusCode !== s.cdekStatus) {
      await this.alerts.send(`СДЭК прислал незнакомый статус ${st.statusCode}: заказ ${await this.number(s)}`, `«${st.statusName ?? ''}». Статус заказа не изменился: проверьте посылку в кабинете СДЭК и сообщите разработчикам код.`);
    }
    if (CLOSED.includes(s.status)) return this.readCancelled(s, st, at);
    if (s.status === 'packed' && (st.statusCode === 'INVALID' || st.statusCode === 'REMOVED')) return this.waybillGone(s, st);

    // Последний код незнаком, а приёмка в истории есть: посылка уже не у поставщика, отменить её как лежащую нельзя
    const status = st.status ?? (st.acceptedAt ? 'handed_over' : null);
    // Утеряна на обратном пути: прямой заказ так и остаётся «не вручён», а судьбу посылки знает обратный
    const lostOnWayBack = s.status === 'lost' && status === 'returning' && s.cdekReturnUuid !== null;
    const to = status && !lostOnWayBack && canMove(s.status, status) ? status : null;
    const accepted = !s.handedOverAt && status !== null;
    const data: Prisma.ShipmentUncheckedUpdateManyInput = {};
    if (st.trackNo && st.trackNo !== s.trackNo) data.trackNo = st.trackNo;
    if (st.statusCode && st.statusCode !== s.cdekStatus) data.cdekStatus = st.statusCode;
    if (st.keepUntil && st.keepUntil.getTime() !== s.keepUntil?.getTime()) data.keepUntil = st.keepUntil;
    if (st.returnUuid && st.returnUuid !== s.cdekReturnUuid) data.cdekReturnUuid = st.returnUuid;
    if (accepted) {
      data.handedOverAt = at;
      // Дату обещали при оформлении, а поставщик мог отгрузить позже
      if (s.transitDays !== null) data.eta = new Date(at.getTime() + s.transitDays * 24 * HOUR);
    }
    if (to) {
      data.status = to;
      data.deliveredAt = to === 'delivered' ? new Date() : null;
    }
    if (Object.keys(data).length) {
      const ids = await this.prisma.$transaction(async (tx) => {
        // Прежний статус — в условии: пока СДЭК отвечал, отправление могли отменить, и «в пути» стёрло бы отмену
        const u = await tx.shipment.updateMany({ where: { id: s.id, status: s.status, handedOverAt: s.handedOverAt }, data });
        if (!u.count) return null;
        // Вместе со статусом: сбой между ними вернул бы проданное в продажу или списал бы вещь дважды
        if (accepted) await this.stock.ship(tx, await tx.shipmentItem.findMany({ where: { shipmentId: s.id } }), at);
        return this.writeEvents(tx, s, st, to, accepted, Boolean(data.trackNo));
      });
      // Отменили ровно в этот миг, а посылка всё равно уехала
      if (!ids) {
        const now = await this.prisma.shipment.findUniqueOrThrow({ where: { id: s.id } });
        if (CLOSED.includes(now.status)) await this.readCancelled(now, st, at);
        return;
      }
      await this.news.announce(...ids);
    }
    if (st.partial || ['returning', 'lost'].includes(to ?? s.status)) await this.readReturn(s.id);
  }

  private async writeEvents(tx: Prisma.TransactionClient, s: Shipment, st: DeliveryOrderState, to: ShipmentStatus | null, accepted: boolean, newTrack: boolean) {
    const now = Date.now();
    const ids: string[] = [];
    const add = async (status: string, note: string | undefined, at: Date, silent = false) => {
      const e = await tx.shipmentEvent.create({ data: { shipmentId: s.id, status, note, at, notifiedAt: silent ? at : null } });
      if (!silent) ids.push(e.id);
    };
    // Опрос мог пропустить приёмку и застать посылку уже в пути: письмо с трек-номером покупателю всё равно нужно.
    // А если она уже ждёт в пункте или вручена — хватит письма об этом
    if (accepted && to && to !== 'handed_over') await add('handed_over', 'СДЭК принял посылку', new Date(now - 1), to !== 'in_transit');
    if (to === 'delivered' && st.partial) {
      await add('delivered', st.reason ?? undefined, new Date(now));
      await add('delivered_partial', PARTIAL_NOTE, new Date(now + 1));
    } else if (to) await add(to, [st.statusName, st.reason].filter(Boolean).join(': ') || undefined, new Date(now));
    else if (newTrack) await add('track', `Трек-номер СДЭК: ${st.trackNo}`, new Date(now), true);
    return ids;
  }

  /** Невручённая посылка едет назад отдельным заказом СДЭК: «вручён» у него — значит, вернулась поставщику */
  private async readReturn(shipmentId: string) {
    const s = await this.prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
    if (!s.cdekReturnUuid || ![...CLOSED, 'returning', 'lost', 'delivered'].includes(s.status)) return;
    const st = await this.delivery.provider.getOrder(s.cdekReturnUuid);
    const to = st.status === 'delivered' ? 'returned' : st.status === 'lost' ? 'lost' : null;
    if (!to || to === s.status) return;
    const note = to === 'returned' ? 'Посылка вернулась поставщику' : `На обратном пути${st.reason ? `: ${st.reason}` : ''}`;
    if (!['returning', 'lost'].includes(s.status)) return this.endParcel(s, to, note);
    const id = await this.prisma.$transaction(async (tx) => {
      const u = await tx.shipment.updateMany({ where: { id: s.id, status: s.status }, data: { status: to } });
      if (!u.count) return null;
      return (await tx.shipmentEvent.create({ data: { shipmentId: s.id, status: to, note } })).id;
    });
    await this.news.announce(id);
  }

  /** Посылка отменённого заказа или невручённая часть доехала, вернулась или пропала: статус прежний, об итоге узнают один раз */
  private async endParcel(s: Shipment, end: string, note?: string, partial = false) {
    const id = await this.prisma.$transaction(async (tx) => {
      // Запись отправления — замок: вебхук и опрос могут прийти вместе
      await tx.shipment.updateMany({ where: { id: s.id }, data: { cdekUuid: s.cdekUuid } });
      const was = (await tx.shipmentEvent.findMany({ where: { shipmentId: s.id, status: { in: [...ENDED, 'lost', 'delivered_partial'] } }, select: { status: true } })).map((e) => e.status);
      // Вручили часть — остальное ещё едет, и у него свой итог
      if (was.includes('returned') || was.includes(end) || (was.includes('delivered_anyway') && !was.includes('delivered_partial'))) return null;
      // Отменённому отправлению отдельное сообщение о части не нужно: о ней скажет сигнал о вручении
      if (partial) await tx.shipmentEvent.create({ data: { shipmentId: s.id, status: 'delivered_partial', note: PARTIAL_NOTE, notifiedAt: new Date() } });
      return (await tx.shipmentEvent.create({ data: { shipmentId: s.id, status: end, note } })).id;
    });
    await this.news.announce(id);
  }

  /** СДЭК отклонил или удалил заказ, а посылка ещё у поставщика: без новой накладной она не уедет */
  private async waybillGone(s: Shipment, st: DeliveryOrderState) {
    // Сразу после создания СДЭК заказа может ещё не видеть — это не удаление
    if (st.statusCode === 'REMOVED' && s.waybillAskedAt && Date.now() - s.waybillAskedAt.getTime() < WAYBILL_BUSY_MS) return;
    const what = st.statusCode === 'INVALID' ? 'отклонена' : 'удалена';
    if (!(await this.dropWaybill(s.id, s.cdekUuid!, `Накладная ${what} в СДЭК — её нужно оформить заново`))) return;
    const full = await this.prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, include: { order: { select: { number: true } }, supplier: true } });
    const number = `${full.order.number}-${s.no}`;
    // Кабинет закрыт: создать новую накладную поставщик не может и о прежней не узнает
    if (full.supplier.status === 'blocked') {
      return this.alerts.send(`Накладная ${what} в СДЭК, а поставщик заблокирован: заказ ${number}`, `Посылка ещё у поставщика и без новой накладной не уедет. Отмените отправление или верните поставщику доступ.\n${forSupport(full)}`, problem(number));
    }
    await this.notifications.notify(s.supplierId, 'order_problem', {
      title: `Накладная по заказу № ${number} ${what} в СДЭК`,
      body: 'Проверьте адрес и телефон получателя и создайте накладную ещё раз.',
      link: `/supplier/orders/${s.id}`,
    });
  }

  private async readCancelled(s: Shipment, st: DeliveryOrderState, at: Date) {
    const data: Prisma.ShipmentUncheckedUpdateInput = {};
    if (st.statusCode && st.statusCode !== s.cdekStatus) data.cdekStatus = st.statusCode;
    if (st.returnUuid && st.returnUuid !== s.cdekReturnUuid) data.cdekReturnUuid = st.returnUuid;
    if (Object.keys(data).length) await this.prisma.shipment.update({ where: { id: s.id }, data });
    if ((st.status !== null || st.acceptedAt) && !s.handedOverAt) await this.sentAnyway(s, at);
    // Отменили после невручения, а СДЭК его отозвал. Прежний код уже заменён новым, поэтому сигнал один
    if (data.cdekStatus && s.cdekStatus && undelivered(readCdekStatus(s.cdekStatus).status ?? '') && ['in_transit', 'ready_for_pickup'].includes(st.status ?? '')) {
      const number = await this.number(s);
      await this.alerts.send(`Деньги возвращены, а посылка снова едет к покупателю: заказ ${number}`, 'Заказ отменён после невручения, но СДЭК снова везёт посылку. Оформите её возврат отправителю в личном кабинете СДЭК.', problem(number));
    }
    if (st.status === 'lost') return this.endParcel(s, 'lost', st.reason ?? undefined);
    if (st.status === 'delivered') {
      await this.endParcel(s, 'delivered_anyway', st.reason ?? undefined, st.partial);
      return st.partial ? this.readReturn(s.id) : undefined;
    }
    if (s.handedOverAt || st.status === 'returning') return this.readReturn(s.id);
    if (st.statusCode === 'REMOVED' && !s.cdekRemovedAt) await this.prisma.shipment.update({ where: { id: s.id }, data: { cdekRemovedAt: new Date() } });
  }

  /**
   * Заказ отменён, резерв снят и вещь снова в продаже, а СДЭК посылку принял: отмена опоздала, или её сдали по старой
   * накладной. Вещи у поставщика нет — списываем её, а посылку возвращает поддержка: сама она не вернётся.
   */
  private async sentAnyway(s: Shipment, at: Date) {
    const first = await this.prisma.$transaction(async (tx) => {
      const u = await tx.shipment.updateMany({ where: { id: s.id, status: { in: CLOSED }, handedOverAt: null }, data: { handedOverAt: at } });
      if (!u.count) return false;
      await tx.shipmentEvent.create({ data: { shipmentId: s.id, status: 'sent_anyway', note: 'СДЭК принял посылку отменённого заказа' } });
      await this.stock.ship(tx, await tx.shipmentItem.findMany({ where: { shipmentId: s.id } }), at, { released: true });
      return true;
    });
    if (!first) return;
    const number = await this.number(s);
    await this.alerts.send(`Отменённый заказ ${number} уехал в СДЭК`, 'Заказ отменён, деньги покупателю возвращаются, а СДЭК принял посылку. Оформите её возврат отправителю в личном кабинете СДЭК.', problem(number));
  }

  private async number(s: { orderId: string; no: number }) {
    const o = await this.prisma.order.findUniqueOrThrow({ where: { id: s.orderId }, select: { number: true } });
    return `${o.number}-${s.no}`;
  }

  /** Отправление по заказу СДЭК из вебхука — прямому или обратному. null — заказ не наш */
  async findByCdek(uuids: string[]) {
    return this.prisma.shipment.findFirst({ where: { OR: [{ cdekUuid: { in: uuids } }, { cdekReturnUuid: { in: uuids } }] }, select: { id: true } });
  }

  /** Опрос раз в час — на случай потерянных вебхуков СДЭК. */
  async pollAll() {
    // Все, а не первые сколько-то: иначе посылка с потерянным вебхуком могла бы не попасть в опрос никогда
    const find = (where: Prisma.ShipmentWhereInput) => this.prisma.shipment.findMany({ where: { cdekUuid: { not: null }, ...where }, select: { id: true }, orderBy: { id: 'asc' } });
    const rows = [
      ...(await find({ status: { in: ['packed', 'handed_over', 'in_transit', 'ready_for_pickup', 'returning'] } })),
      ...(await find({ status: { in: CLOSED }, handedOverAt: null, cdekRemovedAt: null, updatedAt: { gt: new Date(Date.now() - WATCH_CANCELLED_MS) } })),
      // Отменили в пути или после невручения, вручили часть, потеряли: поставщик ждёт вещь, а при утрате нужна претензия
      ...(await find({
        OR: [{ status: { in: [...CLOSED, 'lost'] } }, { status: 'delivered', events: { some: { status: 'delivered_partial' } } }],
        handedOverAt: { gt: new Date(Date.now() - WATCH_SENT_MS) },
        NOT: [{ events: { some: { status: 'returned' } } }, { events: { some: { status: 'delivered_anyway' }, none: { status: 'delivered_partial' } } }],
      })),
    ];
    const all = await eachUntilOutage(rows, (r) => this.refresh(r.id), (r, e) => this.logger.warn(`sync ${r.id}: ${e.message}`));
    if (!all) this.logger.warn('СДЭК не отвечает, статусы дочитаем при следующем опросе');
    return rows.length;
  }

  // ─── сроки отгрузки ──────────────────────────────────────────────────

  /** Раз в минуту: утром последнего дня напомнить поставщику (за заблокированного — поддержке), после срока — сказать ему и поддержке. Каждое один раз */
  async sweep(now = new Date()) {
    const open: Prisma.ShipmentWhereInput = { status: { in: ['confirmed', 'packed'] } };
    const soon = await this.prisma.shipment.findMany({
      where: { ...open, shipRemindedAt: null, shipBy: { gte: now, lte: new Date(now.getTime() + 15 * HOUR) } },
      include: { order: { select: { number: true } }, supplier: true },
      take: 100,
    });
    let reminded = 0;
    const stuck = soon.filter((s) => s.supplier.status === 'blocked');
    if (stuck.length) {
      const { text, staff } = listed(stuck);
      await this.alerts.send(`Сегодня последний день отгрузки, а поставщик заблокирован: заказ ${andMore(stuck)}`, `Сам поставщик заказ уже не отправит. Отмените отправление или верните поставщику доступ.\n${text}`, staff);
    }
    // Отметка — после сообщения: сбой между ними повторит его, а не потеряет
    for (const s of soon) {
      const done = () => this.prisma.shipment.updateMany({ where: { id: s.id }, data: { shipRemindedAt: now } });
      // Подтвердил сегодня же: про срок поставщик только что прочитал в заказе. О заблокированном знает поддержка
      if (stuck.includes(s) || (s.confirmedAt && s.confirmedAt >= shipReminderAt(s.shipBy!))) {
        await done();
        continue;
      }
      reminded++;
      await this.notifications.notify(s.supplierId, 'order_overdue', {
        title: `Сегодня последний день отгрузки заказа № ${s.order.number}-${s.no}`,
        body: `${s.status === 'confirmed' ? 'Упакуйте его, создайте накладную' : s.cdekUuid ? 'Накладная готова' : 'Создайте накладную'} и сдайте посылку в СДЭК до конца дня.`,
        link: `/supplier/orders/${s.id}`,
      });
      await done();
    }

    const late = await this.prisma.shipment.findMany({ where: { ...open, shipOverdueAt: null, shipBy: { lt: now } }, include: { order: { select: { number: true } }, supplier: true }, orderBy: { shipBy: 'asc' }, take: 100 });
    const missed: typeof late = [];
    let silent = 0;
    for (const s of late) {
      // Посылку могли сдать, а уведомление СДЭК потерялось. Не отвечает он — не спрашиваем о каждой: запрос висит 20 секунд
      if (s.cdekUuid) {
        const known = silent < OUTAGE_STREAK && (await this.sync(s.id).then(() => true, (e: Error) => {
          this.logger.warn(`срок отгрузки ${s.id}: ${e.message}`);
          silent = e instanceof ExternalUnavailable ? silent + 1 : 0;
          return false;
        }));
        if (known) silent = 0;
        else if (s.shipBy!.getTime() > now.getTime() - OVERDUE_DOUBT_MS) continue;
      }
      if (await this.prisma.shipment.count({ where: { id: s.id, ...open } })) missed.push(s);
    }
    if (missed.length) {
      const { text, staff } = listed(missed);
      await this.alerts.send(`Не отгружен в срок заказ ${andMore(missed)}`, `Свяжитесь с поставщиком, при необходимости предупредите покупателя.\n${text}`, staff);
    }
    for (const s of missed) {
      await this.notifications.notify(s.supplierId, 'order_overdue', {
        title: `Срок отгрузки заказа № ${s.order.number}-${s.no} прошёл`,
        body: `Посылку нужно было сдать в СДЭК до ${dateRu(s.shipBy!, {})}. Сдайте её сегодня или напишите в поддержку, если отправить не получится.`,
        link: `/supplier/orders/${s.id}`,
      });
      await this.prisma.shipment.updateMany({ where: { id: s.id }, data: { shipOverdueAt: now } });
    }
    return { reminded, overdue: missed.length };
  }
}
