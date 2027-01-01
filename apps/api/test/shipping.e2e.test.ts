import type { INestApplication } from '@nestjs/common';
import { dateRu, shipDeadline, shipReminderAt } from '@aesculap/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertService } from '../src/common/alert.service';
import { ExternalRefused, ExternalUnavailable } from '../src/common/external';
import { CDEK_CODES, readCdekStatus } from '../src/delivery/cdek-statuses';
import type { DeliveryOrderState } from '../src/delivery/delivery.provider';
import { DeliveryService } from '../src/delivery/delivery.service';
import { OrdersService } from '../src/orders/orders.service';
import { ShipmentNewsService } from '../src/orders/shipment-news.service';
import { ShippingService } from '../src/orders/shipping.service';
import { ORIGIN, agent, bootApp, mails } from './helpers';
import { DAY, HOUR, KAZAN, makeShop, type Shop } from './shop';

/** Посылка от накладной до вручения или возврата: статусы, письма, сроки, отмены */
describe('доставка заказа', () => {
  let app: INestApplication;
  let shop: Shop;
  let shipping: ShippingService;
  const provider = () => app.get(DeliveryService).provider;

  beforeAll(async () => {
    app = await bootApp();
    shipping = app.get(ShippingService);
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    shop = await makeShop(app);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Что ответит СДЭК: код, причина и остальное */
  const cdek = (code: string, more: Partial<DeliveryOrderState> & { why?: string } = {}) => {
    const { why, ...rest } = more;
    const r = readCdekStatus(code, why);
    return vi.spyOn(provider(), 'getOrder').mockResolvedValue({ trackNo: '1234567890', statusCode: code, statusName: code, status: r.status, unknown: !r.known, reason: r.reason, ...rest });
  };
  const withWaybill = async () => {
    const o = await shop.paid();
    await shop.step(o.id, 'confirm', 'pack', 'waybill');
    return o;
  };
  /** Письма, уведомления и сигналы поддержке, которые вызвало действие */
  const told = async (run: () => Promise<unknown>) => {
    const from = mails(app).length;
    const before = (await shop.notices()).length;
    const alert = vi.spyOn(app.get(AlertService), 'send');
    await run();
    const res = { buyer: shop.mailsTo('buyer@example.ru', from), supplier: shop.mailsTo('a@sup.ru', from).map((m) => m.subject), notices: (await shop.notices()).slice(before), support: alert.mock.calls.map((c) => c[0]) };
    alert.mockRestore();
    return res;
  };

  describe('письма и уведомления', () => {
    it('передан, ждёт в пункте, вручён: по письму с трек-номером, повторный опрос ничего не дублирует', async () => {
      const o = await withWaybill();
      cdek('CREATED');
      expect((await told(() => shipping.sync(o.id))).buyer).toEqual([]);
      expect(await shop.load(o.id)).toMatchObject({ status: 'packed', handedOverAt: null });

      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      let t = await told(() => Promise.all([shipping.sync(o.id), shipping.sync(o.id), shipping.pollAll()]));
      expect(await shop.load(o.id)).toMatchObject({ status: 'handed_over', trackNo: '1234567890', handedOverAt: expect.any(Date) });
      expect(t.buyer.map((m) => m.subject)).toEqual([expect.stringMatching(/в пути/)]);
      expect(t.buyer[0]!.text).toContain('1234567890');

      cdek('SENT_TO_RECIPIENT_CITY');
      expect((await told(() => shipping.sync(o.id))).buyer).toEqual([]);

      cdek('ACCEPTED_AT_PICK_UP_POINT', { keepUntil: new Date('2027-02-10T00:00:00Z') });
      t = await told(() => shipping.sync(o.id));
      expect(t.buyer).toHaveLength(1);
      expect(t.buyer[0]!.text).toMatch(/ул\. Ленина, 12[\s\S]*1234567890[\s\S]*10\.02\.2027/);
      expect((await shop.buyer.get(`/api/orders/${o.number}`)).body.shipments[0].keepUntil).toBe('2027-02-10T00:00:00.000Z');

      cdek('DELIVERED');
      await shop.prisma.supplier.update({ where: { id: shop.supA.supplierId }, data: { returnAddress: 'Тверь, Возвратная 7' } });
      t = await told(async () => (await shipping.sync(o.id), await shipping.sync(o.id)));
      expect(t.buyer).toHaveLength(1);
      expect(t.buyer[0]!.text).toMatch(/7 дней[\s\S]*до двух лет[\s\S]*7707083893[\s\S]*Тверь, Возвратная 7/);
      expect((await shop.load(o.id)).deliveredAt).toBeInstanceOf(Date);
    });

    it('опрос пропустил приёмку: «в пути» — письмо о передаче, сразу «вручён» — только о вручении', async () => {
      const a = await withWaybill();
      cdek('SENT_TO_RECIPIENT_CITY');
      const t = await told(() => shipping.sync(a.id));
      expect(t.buyer.map((m) => m.subject)).toEqual([expect.stringMatching(/в пути/)]);
      expect((await shop.load(a.id)).events.map((e) => e.status).slice(-2)).toEqual(['handed_over', 'in_transit']);
      vi.restoreAllMocks();
      const b = await withWaybill();
      cdek('DELIVERED');
      expect((await told(() => shipping.sync(b.id))).buyer.map((m) => m.subject)).toEqual([expect.stringMatching(/вручено/)]);
      expect((await shop.prisma.productVariant.findUniqueOrThrow({ where: { id: shop.va } })).stock).toBe(9 - 4);
    });

    it('отгрузили позже обещанного: в письме новая дата; курьерскую посылку отвезли в пункт — домашнего адреса в письме нет', async () => {
      const o = await shop.paid({ delivery: shop.courier });
      await shop.step(o.id, 'confirm', 'pack', 'waybill');
      const { transitDays } = await shop.prisma.shipment.update({ where: { id: o.id }, data: { eta: new Date(Date.now() - DAY) } });
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      let t = await told(() => shipping.sync(o.id));
      const s = await shop.load(o.id);
      expect(transitDays).toBeGreaterThan(0);
      expect(s.eta).toEqual(new Date(s.handedOverAt!.getTime() + transitDays! * DAY));
      expect(t.buyer[0]!.text).toContain(dateRu(s.eta!, {}));

      cdek('ACCEPTED_AT_PICK_UP_POINT');
      t = await told(() => shipping.sync(o.id));
      expect(t.buyer[0]!.text).toMatch(/пункт выдачи СДЭК/);
      expect(t.buyer[0]!.text).not.toMatch(/Баумана/);
    });

    it('отмена покупателем, поддержкой и автоотмена: письмо покупателю, поставщику — кабинет и почта', async () => {
      const a = await shop.paid();
      let t = await told(() => shop.buyer.post(`/api/orders/${a.number}/cancel`).set('Origin', ORIGIN).expect(200));
      expect(t.buyer).toHaveLength(1);
      expect(t.buyer[0]!.text).toMatch(/отменён[\s\S]*Деньги вернутся/i);
      expect(t.notices).toEqual([`Заказ № ${a.number}-1 отменён — не собирайте его`]);
      expect(t.supplier).toHaveLength(1);

      const b = await shop.paid();
      await shop.step(b.id, 'confirm', 'pack');
      t = await told(() => shop.admin.post(`/api/admin/orders/${b.number}/shipments/1/cancel`).set('Origin', ORIGIN).send({ reason: 'Просьба покупателя' }).expect(200));
      expect(t.notices).toEqual([`Заказ № ${b.number}-1 отменён — посылку не сдавайте`]);
      expect(t.buyer).toHaveLength(1);

      const c = await shop.paid();
      await shop.prisma.shipment.update({ where: { id: c.id }, data: { paidAt: new Date(Date.now() - 49 * HOUR) } });
      t = await told(() => app.get(OrdersService).sweep());
      expect([t.buyer.length, t.supplier.length, t.notices.length]).toEqual([1, 1, 1]);

      // О своём отказе поставщика не уведомляем
      const d = await shop.paid();
      t = await told(() => shop.supA.agent.post(`/api/supplier/orders/${d.id}/reject`).set('Origin', ORIGIN).send({ reason: 'Не успеваем' }).expect(200));
      expect([t.buyer.length, t.supplier.length, t.notices.length]).toEqual([1, 0, 0]);
    });

    it('сервер упал между статусом и письмом: событие досылается один раз', async () => {
      const o = await withWaybill();
      const news = app.get(ShipmentNewsService);
      const announce = vi.spyOn(news, 'announce').mockResolvedValueOnce(undefined);
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      expect((await told(() => shipping.sync(o.id))).buyer).toEqual([]);
      announce.mockRestore();
      // Две минуты даём тому запросу, который мог ещё не закончиться
      expect((await told(() => news.sweep())).buyer).toEqual([]);
      expect((await told(async () => (await news.sweep(new Date(Date.now() + 3 * 60_000)), await news.sweep(new Date(Date.now() + 4 * 60_000))))).buyer).toHaveLength(1);
      // Старое не вспоминаем
      await shop.prisma.shipmentEvent.updateMany({ data: { notifiedAt: null, at: new Date(Date.now() - 4 * DAY) } });
      expect((await told(() => news.sweep())).buyer).toEqual([]);
    });
  });

  describe('невручение и утеря', () => {
    const problems = async () => (await shop.admin.get('/api/admin/orders?status=problem').expect(200)).body.map((x: { number: string }) => x.number);

    it('не вручён → едет обратно → вернулся: письма всем, заказ проблемный, пока деньги не возвращены', async () => {
      const o = await withWaybill();
      cdek('ACCEPTED_AT_PICK_UP_POINT');
      await shipping.sync(o.id);
      expect(await problems()).toEqual([]);

      const get = cdek('NOT_DELIVERED', { why: '23', returnUuid: 'back-1' });
      const t = await told(() => shipping.sync(o.id));
      expect(await shop.load(o.id)).toMatchObject({ status: 'returning', cdekReturnUuid: 'back-1' });
      expect(t.buyer.map((m) => m.text)).toEqual([expect.stringMatching(/истёк срок хранения/)]);
      expect(t.notices).toEqual([expect.stringMatching(/не вручён/)]);
      expect(t.support).toEqual([expect.stringMatching(/^Не вручён/)]);
      expect(await problems()).toEqual([o.number]);
      expect((await shop.admin.get('/api/admin/dashboard?refresh=1')).body.queues.problemOrders).toBe(1);
      expect((await shop.buyer.get('/api/orders')).body[0].shipmentStatuses).toEqual(['returning']);

      // Обратная посылка — отдельный заказ СДЭК: «вручён» у неё значит «вернулась»
      get.mockImplementation(async (uuid) => ({ trackNo: null, statusCode: uuid === 'back-1' ? 'DELIVERED' : 'NOT_DELIVERED', statusName: '', status: uuid === 'back-1' ? 'delivered' : 'returning' }));
      const back = await told(() => shipping.pollAll());
      expect(await shop.load(o.id)).toMatchObject({ status: 'returned', deliveredAt: null });
      expect(back.buyer).toEqual([]);
      expect(back.notices).toEqual([expect.stringMatching(/вернулась/)]);
      expect(await problems()).toEqual([o.number]);

      const res = await shop.admin.post(`/api/admin/orders/${o.number}/shipments/1/cancel`).set('Origin', ORIGIN).send({ reason: 'Посылка вернулась' }).expect(200);
      expect(res.body.refunds[0].amount).toBe(o.item.price * 2 + o.deliveryPrice);
      expect(await problems()).toEqual([]);
      // Вещь в продажу вернёт поставщик, когда проверит
      expect((await shop.prisma.productVariant.findUniqueOrThrow({ where: { id: shop.va } })).available).toBe(7);
    });

    it('утеря: заказ проблемный, поддержка и поставщик знают; возврат денег из карточки закрывает вопрос', async () => {
      const o = await withWaybill();
      cdek('NOT_DELIVERED', { why: '26' });
      const t = await told(() => shipping.sync(o.id));
      expect((await shop.load(o.id)).status).toBe('lost');
      expect([t.buyer.length, t.notices.length, t.support.length]).toEqual([1, 1, 1]);
      expect(await problems()).toEqual([o.number]);
      await shop.admin.post(`/api/admin/orders/${o.number}/shipments/1/refund`).set('Origin', ORIGIN)
        .send({ requestId: crypto.randomUUID(), items: [{ itemId: o.item.id, qty: 2 }], withDelivery: true, reason: 'Утеря' }).expect(200);
      expect(await problems()).toEqual([]);
    });

    it('СДЭК отозвал невручение — посылка снова едет и может быть вручена; вернувшуюся уже ничто не меняет', async () => {
      const o = await withWaybill();
      cdek('NOT_DELIVERED', { why: '2' });
      await shipping.sync(o.id);
      cdek('ACCEPTED_AT_PICK_UP_POINT');
      await shipping.sync(o.id);
      expect((await shop.load(o.id)).status).toBe('ready_for_pickup');
      cdek('SENT_TO_TRANSIT_CITY');
      await shipping.sync(o.id);
      expect((await shop.load(o.id)).status).toBe('ready_for_pickup');
      cdek('DELIVERED');
      await shipping.sync(o.id);
      expect((await shop.load(o.id)).status).toBe('delivered');
      await shop.prisma.shipment.update({ where: { id: o.id }, data: { status: 'returned' } });
      await shipping.sync(o.id);
      expect((await shop.load(o.id)).status).toBe('returned');
    });

    it('каждый код из справочника проходит через заказ: статус верный, лишних сигналов нет', async () => {
      const o = await withWaybill();
      const support = vi.spyOn(app.get(AlertService), 'send').mockResolvedValue(undefined);
      const [s] = await shop.prisma.shipment.findMany({ where: { id: o.id } });
      for (const code of CDEK_CODES) {
        await shop.prisma.shipment.update({ where: { id: o.id }, data: { status: 'packed', handedOverAt: new Date(), cdekUuid: s!.cdekUuid, cdekStatus: null, waybillAskedAt: null } });
        support.mockClear();
        const get = cdek(code);
        await shipping.sync(o.id);
        const now = await shop.load(o.id);
        const want = readCdekStatus(code).status;
        expect(now.status, code).toBe(want ?? 'packed');
        // Отклонён или удалён — нужна новая накладная
        expect(now.cdekUuid, code).toBe(['INVALID', 'REMOVED'].includes(code) ? null : s!.cdekUuid);
        expect(support.mock.calls.length, code).toBe(want === 'returning' ? 1 : 0);
        get.mockRestore();
      }
    });

    it('незнакомый код: статус прежний, поддержка узнаёт один раз', async () => {
      const o = await withWaybill();
      cdek('TELEPORTED', { statusName: 'Телепортирован' });
      const t = await told(async () => (await shipping.sync(o.id), await shipping.sync(o.id)));
      expect(t.support).toEqual([`СДЭК прислал незнакомый статус TELEPORTED: заказ ${o.number}-1`]);
      expect(await shop.load(o.id)).toMatchObject({ status: 'packed', cdekStatus: 'TELEPORTED', handedOverAt: null });
    });

    it('незнакомый код после приёмки: посылка уже у СДЭК, отменить её как лежащую нельзя', async () => {
      const o = await withWaybill();
      cdek('TELEPORTED', { acceptedAt: new Date(Date.now() - 1000) });
      const res = await shop.buyer.post(`/api/orders/${o.number}/cancel`).set('Origin', ORIGIN);
      expect(res.status).toBe(400);
      expect(await shop.load(o.id)).toMatchObject({ status: 'handed_over', handedOverAt: expect.any(Date) });
      expect((await shop.prisma.productVariant.findUniqueOrThrow({ where: { id: shop.va } })).stock).toBe(7);
    });

    const refundItems = (o: { number: string; item: { id: string } }, qty: number, withDelivery = false) =>
      shop.admin.post(`/api/admin/orders/${o.number}/shipments/1/refund`).set('Origin', ORIGIN).send({ requestId: crypto.randomUUID(), items: qty ? [{ itemId: o.item.id, qty }] : [], withDelivery, reason: 'Не вручено' }).expect(200);
    const cancel = (number: string) => shop.admin.post(`/api/admin/orders/${number}/shipments/1/cancel`).set('Origin', ORIGIN).send({ reason: 'Возвращаем деньги' });

    it('отмена утраченной и вернувшейся посылки: поставщику сказано, что делать с остатком', async () => {
      const lost = await withWaybill();
      cdek('NOT_DELIVERED', { why: '26' });
      await shipping.sync(lost.id);
      let t = await told(() => cancel(lost.number).expect(200));
      expect(t.notices).toEqual([`Заказ № ${lost.number}-1 отменён — посылка утрачена`]);
      vi.restoreAllMocks();

      const back = await withWaybill();
      cdek('NOT_DELIVERED', { why: '23' });
      await shipping.sync(back.id);
      await shop.prisma.shipment.update({ where: { id: back.id }, data: { status: 'returned', events: { create: { status: 'returned', notifiedAt: new Date() } } } });
      t = await told(() => cancel(back.number).expect(200));
      expect(t.notices).toEqual([`Заказ № ${back.number}-1 отменён — посылка уже у вас`]);
    });

    it('отменили, пока посылка едет: следим за ней дальше, об итоге узнают один раз, статус остаётся «отменён»', async () => {
      const send = async () => {
        vi.restoreAllMocks();
        const o = await withWaybill();
        cdek('SENT_TO_RECIPIENT_CITY');
        await shipping.sync(o.id);
        await cancel(o.number).expect(200);
        return o;
      };
      const twice = () => told(async () => (await shipping.pollAll(), await shipping.pollAll()));
      // Обратный заказ появился уже после отмены
      const back = await send();
      vi.spyOn(provider(), 'getOrder').mockImplementation(async (u) => ({ trackNo: null, statusCode: u === 'back-3' ? 'DELIVERED' : 'NOT_DELIVERED', statusName: '', status: u === 'back-3' ? 'delivered' : 'returning', returnUuid: u === 'back-3' ? null : 'back-3' }));
      let t = await twice();
      expect([t.buyer.length, t.notices, t.support]).toEqual([0, [`Посылка по отменённому заказу № ${back.number}-1 вернулась`], []]);
      expect(await shop.load(back.id)).toMatchObject({ status: 'cancelled', cdekReturnUuid: 'back-3' });

      const lost = await send();
      cdek('NOT_DELIVERED', { why: '26' });
      t = await twice();
      expect([t.buyer.length, t.notices.length, t.support]).toEqual([0, 1, [`Утрачена посылка: заказ ${lost.number}-1`]]);

      const kept = await send();
      cdek('DELIVERED');
      t = await twice();
      expect([t.buyer.length, t.notices.length]).toEqual([0, 0]);
      // Утраченная выше тоже под наблюдением: СДЭК «вручил» и её
      expect(t.support.sort()).toEqual([lost, kept].map((x) => `Вручена посылка, за которую вернули деньги: заказ ${x.number}-1`));
      expect((await shop.load(kept.id)).status).toBe('cancelled');
    });

    it('утраченную отменили, а СДЭК нашёл и вручил её; деньги вернули кнопкой, а посылка дошла — поддержка узнаёт', async () => {
      const a = await withWaybill();
      cdek('NOT_DELIVERED', { why: '26' });
      await shipping.sync(a.id);
      await cancel(a.number).expect(200);
      expect((await told(() => shipping.pollAll())).support).toEqual([]);
      cdek('DELIVERED');
      let t = await told(async () => (await shipping.pollAll(), await shipping.pollAll()));
      expect([t.buyer.length, t.support]).toEqual([0, [`Вручена посылка, за которую вернули деньги: заказ ${a.number}-1`]]);
      vi.restoreAllMocks();

      const b = await withWaybill();
      cdek('NOT_DELIVERED', { why: '23' });
      await shipping.sync(b.id);
      await refundItems(b, 2, true);
      cdek('DELIVERED');
      t = await told(() => shipping.sync(b.id));
      expect([t.buyer.length, t.support]).toEqual([0, [`Вручена посылка, за которую вернули деньги: заказ ${b.number}-1`]]);
    });

    /** Прямой и обратный заказ СДЭК: что отвечает каждый */
    const two = (code: string, why: string | undefined, back: Partial<DeliveryOrderState>) => {
      const r = readCdekStatus(code, why);
      vi.spyOn(provider(), 'getOrder').mockImplementation(async (u) =>
        u.startsWith('back-') ? { trackNo: null, statusCode: 'X', statusName: '', status: null, ...back } : { trackNo: '1', statusCode: code, statusName: code, status: r.status, partial: why === '20', returnUuid: `back-${u}` },
      );
    };
    const poll = (times: number) => told(async () => {
      for (let i = 0; i < times; i++) await shipping.pollAll();
    });

    it('утеряна на обратном пути: сообщаем один раз, сколько ни опрашивай; нашлась — поставщик и поддержка узнают', async () => {
      const o = await withWaybill();
      two('NOT_DELIVERED', '23', {});
      await shipping.sync(o.id);
      two('NOT_DELIVERED', '23', { status: 'lost' });
      let t = await poll(1);
      expect([t.buyer.length, t.notices, t.support]).toEqual([1, [`Посылка по заказу № ${o.number}-1 утрачена в СДЭК`], [`Утрачена посылка: заказ ${o.number}-1`]]);
      t = await poll(3);
      expect([t.buyer.length, t.notices.length, t.support.length]).toEqual([0, 0, 0]);
      expect((await shop.load(o.id)).status).toBe('lost');

      two('NOT_DELIVERED', '23', { status: 'delivered' });
      t = await poll(2);
      expect([t.buyer.length, t.notices, t.support]).toEqual([0, [`Невручённая посылка по заказу № ${o.number}-1 вернулась`], [`Утраченная посылка нашлась: заказ ${o.number}-1`]]);
      expect((await shop.load(o.id)).status).toBe('returned');
    });

    it('отменили в пути, а СДЭК вручил часть: за остальным следим дальше, об утере узнаём', async () => {
      const o = await withWaybill();
      cdek('SENT_TO_RECIPIENT_CITY');
      await shipping.sync(o.id);
      await cancel(o.number).expect(200);
      two('DELIVERED', '20', {});
      const alert = vi.spyOn(app.get(AlertService), 'send');
      await shipping.pollAll();
      await shipping.pollAll();
      expect(alert.mock.calls.map((c) => c[1])).toEqual([expect.stringContaining('часть посылки, остальное едет обратно')]);
      alert.mockRestore();
      two('DELIVERED', '20', { status: 'lost' });
      const t = await poll(2);
      expect([t.buyer.length, t.notices, t.support]).toEqual([0, [`Посылка по заказу № ${o.number}-1 утрачена в СДЭК`], [`Утрачена посылка: заказ ${o.number}-1`]]);
      two('DELIVERED', '20', { status: 'delivered' });
      expect((await poll(2)).notices).toEqual([`Посылка по отменённому заказу № ${o.number}-1 вернулась`]);
      expect(await problems()).toEqual([]);
    });

    it('деньги вернули за всё, а посылка снова ждёт покупателя: его не зовём, поддержка узнаёт; вручили часть — второй раз вернуть не просим', async () => {
      const o = await withWaybill();
      cdek('NOT_DELIVERED', { why: '23' });
      await shipping.sync(o.id);
      await refundItems(o, 2, true);
      cdek('ACCEPTED_AT_PICK_UP_POINT');
      let t = await told(() => shipping.sync(o.id));
      expect([t.buyer.length, t.support]).toEqual([0, [`Деньги возвращены, а посылка ждёт покупателя в пункте: заказ ${o.number}-1`]]);
      cdek('DELIVERED', { partial: true });
      t = await told(() => shipping.sync(o.id));
      expect([t.buyer.length, t.notices, t.support]).toEqual([0, [`Вручена часть заказа № ${o.number}-1`], [`Вручена посылка, за которую вернули деньги: заказ ${o.number}-1`]]);
      expect(await problems()).toEqual([]);
    });

    it('СДЭК отозвал невручение уже после возврата денег: поддержка узнаёт до вручения, один раз; обычная дорога — без сигналов', async () => {
      const o = await withWaybill();
      cdek('SENT_TO_RECIPIENT_CITY');
      expect((await poll(2)).support).toEqual([]);
      cdek('NOT_DELIVERED', { why: '23' });
      await shipping.sync(o.id);
      await refundItems(o, 2, true);
      cdek('TAKEN_BY_COURIER');
      let t = await poll(3);
      expect([t.buyer.length, t.notices.length, t.support]).toEqual([0, 0, [`Деньги возвращены, а посылка снова едет к покупателю: заказ ${o.number}-1`]]);
      vi.restoreAllMocks();

      const b = await withWaybill();
      cdek('NOT_DELIVERED', { why: '23' });
      await shipping.sync(b.id);
      await cancel(b.number).expect(200);
      cdek('ACCEPTED_AT_PICK_UP_POINT');
      t = await told(async () => (await shipping.sync(b.id), await shipping.sync(b.id)));
      expect([t.buyer.length, t.notices.length, t.support]).toEqual([0, 0, [`Деньги возвращены, а посылка снова едет к покупателю: заказ ${b.number}-1`]]);
    });

    it('вопрос о невручённой части закрывает только возврат за неё; отказ платёжки по другому возврату снова его не открывает', async () => {
      const o = await withWaybill();
      cdek('DELIVERED', { partial: true });
      await shipping.sync(o.id);
      await shop.prisma.payout.updateMany({ data: { manual: true } });
      const state = async () => [await problems(), (await shop.admin.get('/api/admin/payouts/registry').expect(200)).body.pending.waiting.rows];
      const open = [[o.number], 1];
      await refundItems(o, 0, true);
      expect(await state()).toEqual(open);

      // Поддержка решила заявку на вручённую вещь: это не ответ на вопрос о второй
      await shop.buyer.post(`/api/orders/${o.number}/shipments/1/return`).set('Origin', ORIGIN).send({ kind: 'defect', items: [{ itemId: o.item.id, qty: 1 }], reason: 'Разошёлся шов' }).expect(200);
      const { id } = await shop.prisma.returnRequest.findFirstOrThrow();
      await shop.admin.post(`/api/admin/orders/${o.number}/returns/${id}/refund`).set('Origin', ORIGIN).send({ withDelivery: false }).expect(200);
      expect(await state()).toEqual(open);

      await shop.admin.post(`/api/admin/orders/${o.number}/shipments/1/partial-settled`).set('Origin', ORIGIN).send({}).expect(200);
      expect(await state()).toEqual([[], 0]);
      vi.spyOn(app.get(OrdersService).payments, 'createRefund').mockRejectedValue(new ExternalRefused('Платёжный сервис отклонил возврат', 400, 'Недостаточно денег'));
      const send = () => shop.admin.post(`/api/admin/orders/${o.number}/shipments/1/refund`).set('Origin', ORIGIN).send({ requestId: crypto.randomUUID(), items: [{ itemId: o.item.id, qty: 1 }], withDelivery: false, reason: 'Ещё одна' });
      await send().expect(502);
      expect(await state()).toEqual([[], 0]);
      // А свой отказ — открывает
      await shop.prisma.shipmentEvent.updateMany({ where: { status: 'delivered_partial' }, data: { bySupport: false } });
      await send().expect(502);
      expect(await state()).toEqual(open);
    });

    it('карточку открыли до приёмки, вебхук пришёл позже: отмена предупреждает, повторная проходит', async () => {
      const o = await withWaybill();
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      await shipping.sync(o.id);
      const send = (handedOver: boolean) => shop.admin.post(`/api/admin/orders/${o.number}/shipments/1/cancel`).set('Origin', ORIGIN).send({ reason: 'Просьба покупателя', handedOver });
      expect((await send(false)).status).toBe(409);
      expect((await shop.load(o.id)).status).toBe('handed_over');
      await send(true).expect(200);
    });

    it('деньги уже вернули, а посылка пропала на обратном пути: покупателю второй раз ничего не обещаем', async () => {
      const o = await withWaybill();
      cdek('NOT_DELIVERED', { why: '23' });
      await shipping.sync(o.id);
      await shop.admin.post(`/api/admin/orders/${o.number}/shipments/1/refund`).set('Origin', ORIGIN)
        .send({ requestId: crypto.randomUUID(), items: [{ itemId: o.item.id, qty: 2 }], withDelivery: true, reason: 'Не вручена' }).expect(200);
      cdek('NOT_DELIVERED', { why: '26' });
      const from = mails(app).length;
      const alert = vi.spyOn(app.get(AlertService), 'send');
      await shipping.sync(o.id);
      expect((await shop.load(o.id)).status).toBe('lost');
      expect(shop.mailsTo('buyer@example.ru', from)).toEqual([]);
      expect(alert.mock.calls.map((c) => c[1])).toEqual([expect.stringMatching(/уже возвращены[\s\S]*претензию/)]);
    });

    it('список «Проблемные» говорит, в чём дело', async () => {
      const reasons = async () => (await shop.admin.get('/api/admin/orders?status=problem').expect(200)).body.map((x: { shipments: { problem: string | null }[] }) => x.shipments[0]!.problem);
      const o = await withWaybill();
      cdek('NOT_DELIVERED', { why: '23' });
      await shipping.sync(o.id);
      expect(await reasons()).toEqual(['Не вручён, деньги не возвращены']);
      await shop.prisma.shipment.update({ where: { id: o.id }, data: { status: 'packed', shipBy: new Date(Date.now() - 1000) } });
      expect(await reasons()).toEqual(['Срок отгрузки прошёл']);
      await shop.prisma.shipment.update({ where: { id: o.id }, data: { status: 'new', paidAt: new Date(Date.now() - 25 * HOUR) } });
      expect(await reasons()).toEqual(['Не подтверждён больше суток']);
      expect((await shop.supA.agent.get('/api/supplier/orders/counters')).body).toMatchObject({ overdue: 1, lateToShip: 0 });
    });

    it('вручена часть посылки: поддержка возвращает деньги за остальное', async () => {
      const o = await withWaybill();
      cdek('DELIVERED', { why: '20', partial: true });
      const t = await told(() => shipping.sync(o.id));
      expect((await shop.load(o.id)).status).toBe('delivered');
      expect(t.support).toEqual([`Вручена часть заказа ${o.number}-1`]);
      expect(t.buyer.map((m) => m.subject)).toEqual([expect.stringMatching(/вручено/)]);
      expect(t.buyer[0]!.text).toMatch(/Вы забрали не все вещи/);
      expect(t.notices).toEqual([`Вручена часть заказа № ${o.number}-1`]);
      // Обычный возврат вручённой вещи вопроса о невручённой не закрывает: заказ в «Проблемных», поставщику не платим
      await shop.prisma.payout.updateMany({ data: { manual: true } });
      const pays = async () => (await shop.admin.get('/api/admin/payouts/registry').expect(200)).body.pending.waiting.rows;
      await shop.prisma.shipmentItem.updateMany({ data: { returnedQty: 1 } });
      expect([await problems(), await pays()]).toEqual([[o.number], 1]);
      await refundItems(o, 1);
      expect([await problems(), await pays()]).toEqual([[], 0]);
    });

    it('невручённая часть едет обратно: следим и за ней; если возвращать нечего, поддержка закрывает вопрос', async () => {
      const o = await withWaybill();
      vi.spyOn(provider(), 'getOrder').mockImplementation(async (u) => ({ trackNo: null, statusCode: 'DELIVERED', statusName: '', status: 'delivered', partial: u !== 'back-4', returnUuid: u === 'back-4' ? null : 'back-4' }));
      const get = vi.mocked(provider().getOrder);
      const real = get.getMockImplementation()!;
      get.mockImplementation(async (u) => (u === 'back-4' ? { trackNo: null, statusCode: 'CREATED', statusName: '', status: null } : real(u)));
      await shipping.sync(o.id);
      expect(await shop.load(o.id)).toMatchObject({ status: 'delivered', cdekReturnUuid: 'back-4' });
      get.mockImplementation(real);
      const t = await told(async () => (await shipping.pollAll(), await shipping.pollAll()));
      expect([t.buyer.length, t.notices, t.support]).toEqual([0, [`Невручённая посылка по заказу № ${o.number}-1 вернулась`], []]);
      expect((await shop.load(o.id)).status).toBe('delivered');

      expect((await shop.admin.get(`/api/admin/orders/${o.number}`)).body.shipments[0].partialOpen).toBe(true);
      const settled = await shop.admin.post(`/api/admin/orders/${o.number}/shipments/1/partial-settled`).set('Origin', ORIGIN).send({}).expect(200);
      expect(settled.body.shipments[0].partialOpen).toBe(false);
      expect(await problems()).toEqual([]);
      expect((await shop.buyer.post(`/api/admin/orders/${o.number}/shipments/1/partial-settled`).set('Origin', ORIGIN).send({})).status).toBe(403);
    });

    it('аварийные выплаты: за невручённое поставщику не платим, пока не решено с деньгами покупателя', async () => {
      const o = await withWaybill();
      await shop.prisma.payout.updateMany({ data: { manual: true } });
      const waiting = async () => (await shop.admin.get('/api/admin/payouts/registry').expect(200)).body.pending;
      cdek('NOT_DELIVERED', { why: '26' });
      await shipping.sync(o.id);
      expect(await waiting()).toMatchObject({ suppliers: [], waiting: { rows: 1 } });
      await shop.prisma.shipmentItem.updateMany({ data: { returnedQty: 2 } });
      expect(await waiting()).toMatchObject({ suppliers: [{ rows: 1 }], waiting: { rows: 0 } });
    });
  });

  describe('накладная', () => {
    it('в СДЭК уходят габариты и цена из товара, подъезд, этаж, домофон и комментарий; до пункта — без адреса', async () => {
      const create = vi.spyOn(provider(), 'createOrder');
      const o = await shop.paid({ delivery: shop.courier });
      // Поставщик поменял габариты после покупки: цена доставки посчитана по прежним
      await shop.prisma.productVariant.update({ where: { id: shop.va }, data: { lengthMm: 900, weightG: 9000 } });
      await shop.step(o.id, 'confirm', 'pack', 'waybill');
      expect(create.mock.calls[0]![0]).toMatchObject({
        number: `${o.number}-1`, to: { type: 'courier', address: 'ул. Баумана, 5, кв. 12, подъезд 2, этаж 5, домофон 45К' }, comment: 'Позвоните за час',
        parcel: { weightG: 1000, lengthCm: 30, widthCm: 25, heightCm: 8, value: 800000 },
      });
      const d = (await shop.supA.agent.get(`/api/supplier/orders/${o.id}`)).body;
      expect(d).toMatchObject({ status: 'packed', hasWaybill: true, entrance: 'подъезд 2, этаж 5, домофон 45К', comment: 'Позвоните за час' });
      expect((await shop.admin.get(`/api/admin/orders/${o.number}`)).body.shipments[0]).toMatchObject({ entrance: 'подъезд 2, этаж 5, домофон 45К', comment: 'Позвоните за час', handedOver: false });
      const p = await shop.paid();
      await shop.step(p.id, 'confirm', 'pack', 'waybill');
      expect(create.mock.calls[1]![0]).toMatchObject({ to: { type: 'pvz', pvzCode: '424-PVZ1', address: undefined }, comment: undefined });
    });

    it('отмена удаляет заказ в СДЭК; не вышло сразу — удалит опрос; принятую посылку не отменить', async () => {
      const del = vi.spyOn(provider(), 'deleteOrder');
      const created = vi.spyOn(provider(), 'getOrder').mockResolvedValue({ trackNo: null, statusCode: 'CREATED', statusName: 'Создан', status: null });
      const a = await withWaybill();
      const uuid = (await shop.load(a.id)).cdekUuid;
      const res = await shop.buyer.post(`/api/orders/${a.number}/cancel`).set('Origin', ORIGIN).expect(200);
      expect(res.body.status).toBe('cancelled');
      expect(del.mock.calls).toEqual([[uuid]]);
      expect((await shop.load(a.id)).cdekRemovedAt).toBeInstanceOf(Date);
      await shipping.pollAll();
      expect(del).toHaveBeenCalledTimes(1);

      const b = await withWaybill();
      del.mockRejectedValueOnce(new ExternalUnavailable('СДЭК не отвечает'));
      await shop.buyer.post(`/api/orders/${b.number}/cancel`).set('Origin', ORIGIN).expect(200);
      expect((await shop.load(b.id)).cdekRemovedAt).toBeNull();
      await shipping.pollAll();
      expect((await shop.load(b.id)).cdekRemovedAt).toBeInstanceOf(Date);
      expect(del).toHaveBeenCalledTimes(3);

      created.mockRestore();
      const c = await withWaybill();
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      const late = await shop.buyer.post(`/api/orders/${c.number}/cancel`).set('Origin', ORIGIN);
      expect([late.status, late.body.message]).toEqual([400, 'Отправление уже передано в доставку']);
      expect((await shop.load(c.id)).status).toBe('handed_over');
      expect((await shop.buyer.post(`/api/orders/${c.number}/cancel`).set('Origin', ORIGIN)).body.message).toMatch(/Откажитесь от них при получении/);
    });

    it('одну посылку СДЭК уже принял, вторая ещё у поставщика: вторая отменяется', async () => {
      const o = await shop.paid({ both: true });
      await shop.step(o.id, 'confirm', 'pack', 'waybill');
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      const res = await shop.buyer.post(`/api/orders/${o.number}/cancel`).set('Origin', ORIGIN).expect(200);
      expect(res.body.shipments.map((s: { status: string }) => s.status)).toEqual(['handed_over', 'cancelled']);
    });

    it('заказ отменили, пока СДЭК создавал накладную, — она удаляется', async () => {
      const o = await shop.paid();
      await shop.step(o.id, 'confirm', 'pack');
      const real = provider().createOrder.bind(provider());
      vi.spyOn(provider(), 'createOrder').mockImplementationOnce(async (x) => {
        const r = await real(x);
        await shop.admin.post(`/api/admin/orders/${o.number}/shipments/1/cancel`).set('Origin', ORIGIN).send({ reason: 'Передумал' }).expect(200);
        return r;
      });
      const del = vi.spyOn(provider(), 'deleteOrder');
      await shop.supA.agent.post(`/api/supplier/orders/${o.id}/waybill`).set('Origin', ORIGIN);
      expect(del).toHaveBeenCalledTimes(1);
      expect(await shop.load(o.id)).toMatchObject({ status: 'cancelled', cdekUuid: expect.any(String), cdekRemovedAt: expect.any(Date) });
    });
  });

  describe('срок отгрузки', () => {
    it('напоминание утром последнего дня, сигнал сразу после срока — по одному разу; сданное в срок не тревожит', async () => {
      const o = await shop.paid();
      await shop.step(o.id, 'confirm');
      const s = await shop.load(o.id);
      const by = shipDeadline(s.confirmedAt!, 2);
      expect(s.shipBy).toEqual(by);
      const at = (d: Date, ms: number) => new Date(d.getTime() + ms);
      const problem = async () => (await shop.prisma.shipment.findUniqueOrThrow({ where: { id: o.id } })).shipOverdueAt;

      expect(await shipping.sweep(at(shipReminderAt(by), -1))).toEqual({ reminded: 0, overdue: 0 });
      let t = await told(async () => {
        expect(await shipping.sweep(shipReminderAt(by))).toEqual({ reminded: 1, overdue: 0 });
        expect(await shipping.sweep(at(shipReminderAt(by), 1))).toEqual({ reminded: 0, overdue: 0 });
      });
      expect(t.notices).toEqual([expect.stringMatching(/последний день отгрузки/)]);
      expect(t.supplier).toHaveLength(1);
      // Ровно в срок — ещё не просрочка
      expect(await shipping.sweep(by)).toEqual({ reminded: 0, overdue: 0 });
      expect(await problem()).toBeNull();
      t = await told(async () => {
        expect(await shipping.sweep(at(by, 1))).toEqual({ reminded: 0, overdue: 1 });
        expect(await shipping.sweep(at(by, HOUR))).toEqual({ reminded: 0, overdue: 0 });
      });
      expect(t.notices).toEqual([expect.stringMatching(/Срок отгрузки .* прошёл/)]);
      expect(t.support).toEqual([`Не отгружен в срок заказ ${o.number}-1`]);

      await shop.prisma.shipment.update({ where: { id: o.id }, data: { shipBy: new Date(Date.now() - 1000) } });
      expect((await shop.admin.get('/api/admin/orders?status=problem')).body).toHaveLength(1);
      expect((await shop.supA.agent.get(`/api/supplier/orders/${o.id}`)).body.overdue).toBe(true);

      const sent = await withWaybill();
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      const due = (await shop.load(sent.id)).shipBy!;
      // Посылку сдали, а вебхук потерялся: перед сигналом спрашиваем СДЭК
      expect(await shipping.sweep(at(due, 1))).toEqual({ reminded: 1 - 1, overdue: 0 });
      expect((await shop.load(sent.id)).status).toBe('handed_over');
    });

    it('СДЭК молчит: не спрашиваем о каждой посылке и не считаем просроченными те, что могли сдать, — но не дольше трёх часов', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) ids.push((await withWaybill()).id);
      const { shipBy } = await shop.load(ids[0]!);
      const get = vi.spyOn(provider(), 'getOrder').mockRejectedValue(new ExternalUnavailable('СДЭК не отвечает'));
      get.mockClear();
      expect(await shipping.sweep(new Date(shipBy!.getTime() + HOUR))).toEqual({ reminded: 0, overdue: 0 });
      expect(get).toHaveBeenCalledTimes(3);
      const t = await told(async () => expect(await shipping.sweep(new Date(shipBy!.getTime() + 4 * HOUR))).toEqual({ reminded: 0, overdue: 4 }));
      expect(t.notices).toHaveLength(4);
      expect(t.support).toEqual([expect.stringMatching(/и ещё 3$/)]);
    });

    it('отгрузка в день подтверждения: напоминание через минуту после подтверждения не приходит', async () => {
      await shop.prisma.supplier.update({ where: { id: shop.supA.supplierId }, data: { shipDays: 0 } });
      const o = await shop.paid();
      await shop.step(o.id, 'confirm');
      const by = (await shop.load(o.id)).shipBy!;
      // Подтвердили после девяти утра
      await shop.prisma.shipment.update({ where: { id: o.id }, data: { confirmedAt: new Date(shipReminderAt(by).getTime() + HOUR) } });
      expect(await shipping.sweep(new Date(shipReminderAt(by).getTime() + 2 * HOUR))).toEqual({ reminded: 0, overdue: 0 });
      expect(await shipping.sweep(new Date(by.getTime() + 1))).toEqual({ reminded: 0, overdue: 1 });
    });
  });

  describe('вебхук СДЭК', () => {
    const hook = (body: object) => agent(app).post('/api/delivery/cdek-webhook').send({ type: 'ORDER_STATUS', ...body });

    it('статус берётся из СДЭК, а не из тела; обратный заказ находит прямой; сбой не роняет ответ', async () => {
      const o = await withWaybill();
      const uuid = (await shop.load(o.id)).cdekUuid!;
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      await hook({ uuid, attributes: { code: 'DELIVERED' } }).expect(200);
      expect((await shop.load(o.id)).status).toBe('handed_over');

      cdek('NOT_DELIVERED', { returnUuid: 'back-2' });
      await hook({ uuid: 'back-2', attributes: { code: 'CREATED', related_entities: [{ type: 'direct_order', uuid }] } }).expect(200);
      expect(await shop.load(o.id)).toMatchObject({ status: 'returning', cdekReturnUuid: 'back-2' });
      vi.spyOn(provider(), 'getOrder').mockImplementation(async (u) => ({ trackNo: null, statusCode: u === 'back-2' ? 'DELIVERED' : 'NOT_DELIVERED', statusName: '', status: u === 'back-2' ? 'delivered' : 'returning' }));
      await hook({ uuid: 'back-2', attributes: { code: 'DELIVERED' } }).expect(200);
      expect((await shop.load(o.id)).status).toBe('returned');

      vi.spyOn(provider(), 'getOrder').mockRejectedValue(new ExternalUnavailable('СДЭК не отвечает'));
      await hook({ uuid, attributes: { code: 'DELIVERED' } }).expect(200);
      for (const attributes of [undefined, { code: 5 }, { related_entities: 'x' }, { related_entities: [null, { uuid: 7 }] }]) await hook({ uuid: 'чужой', attributes }).expect(200);
    });
  });

  describe('расчёт доставки при оформлении', () => {
    it('первый запрос с ошибкой, второй успешен; сбой по одному поставщику не прячет второго', async () => {
      const lines = [{ variantId: shop.va, qty: 1 }, { variantId: shop.vb, qty: 1 }];
      const quote = async () => (await agent(app).post('/api/checkout/quote').set('Origin', ORIGIN).send({ lines, cityCode: KAZAN }).expect(200)).body as { supplierId: string; options: unknown[]; failed?: boolean }[];
      const real = provider().quote.bind(provider());
      const q = vi.spyOn(provider(), 'quote').mockImplementation(async (from, to, parcel) => {
        if (parcel.value === 400000) throw new ExternalUnavailable('СДЭК не отвечает');
        return real(from, to, parcel);
      });
      const bad = await quote();
      expect(bad.map((r) => [r.supplierId === shop.supA.supplierId, r.options.length, Boolean(r.failed)])).toEqual([[true, 0, true], [false, 2, false]]);
      q.mockRestore();
      const good = await quote();
      expect(good.map((r) => [r.options.length, Boolean(r.failed)])).toEqual([[2, false], [2, false]]);
    });
  });
});
