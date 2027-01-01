import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertService } from '../src/common/alert.service';
import { ExternalRefused, ExternalUnavailable } from '../src/common/external';
import { MailTemplatesService } from '../src/common/mail-templates.service';
import { RedisService } from '../src/common/redis.service';
import { readCdekStatus } from '../src/delivery/cdek-statuses';
import type { DeliveryDestination } from '../src/delivery/delivery.provider';
import { DeliveryService } from '../src/delivery/delivery.service';
import { AdminOrdersController } from '../src/orders/admin-orders.controller';
import { OrdersService } from '../src/orders/orders.service';
import { HELD } from '../src/orders/refunds.service';
import { ShipmentNewsService } from '../src/orders/shipment-news.service';
import { ShippingService } from '../src/orders/shipping.service';
import { ORIGIN, PASSWORD, bootApp, mails, makeUser, type Agent } from './helpers';
import { DAY, makeShop, type Shop } from './shop';

const DOWN = () => new ExternalUnavailable('СДЭК не отвечает', 'таймаут');

/** Поддержка внутри заказа: получатель и адрес до отгрузки, письма ещё раз, статус из СДЭК, заметки и журнал */
describe('работа поддержки в заказе', () => {
  let app: INestApplication;
  let shop: Shop;
  const provider = () => app.get(DeliveryService).provider;

  beforeAll(async () => {
    app = await bootApp();
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    shop = await makeShop(app);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type O = { number: string; id: string; orderId: string };
  const call = (o: O, method: 'put' | 'post', path: string, body: object = {}, who: Agent = shop.admin) => who[method](`/api/admin/orders/${o.number}${path}`).set('Origin', ORIGIN).send(body);
  const recipient = (o: O, body: object) => call(o, 'put', '/recipient', body);
  const address = (o: O, no: number, body: object) => call(o, 'put', `/shipments/${no}/address`, body);
  const card = async (o: O, who: Agent = shop.admin) => (await who.get(`/api/admin/orders/${o.number}`).expect(200)).body;
  const order = (o: O) => shop.prisma.order.findUniqueOrThrow({ where: { id: o.orderId } });
  const second = (o: O) => shop.prisma.shipment.findFirstOrThrow({ where: { orderId: o.orderId, no: 2 } });
  const withWaybill = async (opts: Parameters<Shop['paid']>[0] = {}) => {
    const o = await shop.paid(opts);
    await shop.step(o.id, 'confirm', 'pack', 'waybill');
    return o;
  };
  const stepB = async (id: string, ...names: string[]) => {
    for (const n of names) await shop.supB.agent.post(`/api/supplier/orders/${id}/${n}`).set('Origin', ORIGIN).send({}).expect(200);
  };
  const cdek = (code: string) => vi.spyOn(provider(), 'getOrder').mockResolvedValue({ trackNo: '1234567890', statusCode: code, statusName: code, status: readCdekStatus(code).status });
  const told = async (run: () => PromiseLike<unknown>) => {
    const from = mails(app).length;
    const before = (await shop.notices()).length;
    const alert = vi.spyOn(app.get(AlertService), 'send');
    await run();
    const res = { mails: mails(app).slice(from).filter((m) => m.to !== 'a@sup.ru' && m.to !== 'b@sup.ru'), notices: (await shop.notices()).slice(before), support: alert.mock.calls.length };
    alert.mockRestore();
    return res;
  };
  const NEW = { name: 'Анна Петрова', phone: '+7 (912) 000-11-22' };

  describe('получатель и адрес до отгрузки', () => {
    it('накладной ещё нет: новые данные уходят в СДЭК, их видит поставщик; владельцу аккаунта — одно письмо без самих данных', async () => {
      const o = await shop.paid({ both: true });
      const t = await told(() => recipient(o, { ...NEW, email: 'anna@example.ru' }).expect(200));
      // Письмо — на адрес аккаунта, а не на новый: его мог продиктовать чужой человек
      expect(t.mails.map((m) => m.to)).toEqual(['buyer@example.ru']);
      expect(t.mails[0]!.text).toMatch(/имя, телефон, email[\s\S]*Если это были не вы, ответьте на это письмо/);
      expect(t.mails[0]!.text).not.toMatch(/Анна|912|anna@/);
      // Накладной нет — печатать заново нечего
      expect(t.notices).toEqual([]);

      await address(o, 1, { pvzCode: '424-PVZ2' }).expect(200);
      await address(o, 2, { street: 'ул. Мира, 1', flat: '', entrance: '3', floor: '', intercom: '', comment: '' }).expect(200);
      expect(await card(o)).toMatchObject({
        customer: { name: NEW.name, recipientEmail: 'anna@example.ru', email: 'buyer@example.ru' },
        shipments: [
          { address: 'Казань, пр-т Мира, 45 (424-PVZ2)', pvzCode: '424-PVZ2' },
          { address: 'Казань, ул. Мира, 1', entrance: 'подъезд 3', comment: null, place: { street: 'ул. Мира, 1', flat: '', entrance: '3' } },
        ],
      });

      const create = vi.spyOn(provider(), 'createOrder');
      await shop.step(o.id, 'confirm', 'pack', 'waybill');
      const b = await second(o);
      await stepB(b.id, 'confirm', 'pack', 'waybill');
      expect(create.mock.calls[0]![0]).toMatchObject({ to: { type: 'pvz', cityCode: 424, pvzCode: '424-PVZ2' }, recipient: { name: NEW.name, email: 'anna@example.ru' } });
      expect(create.mock.calls[0]![0].recipient.phone.replace(/\D/g, '')).toBe('79120001122');
      expect(create.mock.calls[1]![0]).toMatchObject({ to: { type: 'courier', address: 'ул. Мира, 1, подъезд 3' }, comment: undefined });
      expect((await shop.supA.agent.get(`/api/supplier/orders/${o.id}`)).body).toMatchObject({ address: 'Казань, пр-т Мира, 45 (424-PVZ2)', customer: { name: NEW.name, email: 'anna@example.ru' } });

      // Следующее письмо о заказе — уже на новый адрес
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      const after = await told(() => app.get(ShippingService).sync(o.id));
      expect(after.mails.map((m) => m.to)).toEqual(['anna@example.ru']);
    });

    it('накладная есть: меняется она же, поставщику — одна просьба распечатать заново; то же самое ещё раз ничего не шлёт', async () => {
      const o = await withWaybill();
      const { cdekUuid } = await shop.load(o.id);
      const update = vi.spyOn(provider(), 'updateOrder');
      const t = await told(() => recipient(o, NEW).expect(200));
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith(cdekUuid, expect.objectContaining({ to: expect.objectContaining({ type: 'pvz', pvzCode: '424-PVZ1' }), recipient: expect.objectContaining({ name: NEW.name, email: 'buyer@example.ru' }) }));
      expect(t.mails).toHaveLength(1);
      expect(t.notices).toEqual([`Данные получателя по заказу № ${o.number}-1 изменены`]);
      expect(await shop.load(o.id)).toMatchObject({ cdekUuid, status: 'packed' });

      const again = await told(() => recipient(o, NEW).expect(200));
      expect(again).toEqual({ mails: [], notices: [], support: 0 });
      expect(update).toHaveBeenCalledTimes(1);
      expect(await shop.prisma.auditLog.count({ where: { action: 'order.recipient.update' } })).toBe(1);

      // Email на накладной не печатают
      const mail = await told(() => recipient(o, { email: 'anna@example.ru' }).expect(200));
      expect([mail.mails.length, mail.notices.length]).toEqual([1, 0]);
      expect(update.mock.calls[1]![1].recipient.email).toBe('anna@example.ru');
    });

    it('СДЭК не принял, молчит или ещё думает: в заказе прежние данные, писем нет, сотрудник читает почему', async () => {
      const o = await withWaybill();
      const update = vi.spyOn(provider(), 'updateOrder');
      const cases = [
        [() => update.mockRejectedValueOnce(DOWN()), 502, /не ответил, поэтому в заказе ничего не изменилось/],
        [() => update.mockResolvedValueOnce({ state: 'pending' }), 409, /ещё проверяет изменения/],
        [() => update.mockResolvedValueOnce({ state: 'invalid', reason: 'телефон указан неверно' }), 400, /СДЭК не принял изменения: телефон указан неверно/],
      ] as const;
      for (const [answer, status, message] of cases) {
        answer();
        const t = await told(async () => {
          const r = await recipient(o, NEW);
          expect([r.status, r.body.message]).toEqual([status, expect.stringMatching(message)]);
        });
        expect(t).toEqual({ mails: [], notices: [], support: 0 });
      }
      expect(await order(o)).toMatchObject({ recipientName: 'Елена Смирнова' });
      expect(await shop.prisma.shipmentEvent.count({ where: { status: 'recipient_changed' } })).toBe(0);
      expect(await shop.prisma.auditLog.count({ where: { action: 'order.recipient.update' } })).toBe(0);
      // Отказ не запирает заказ: следующая попытка проходит
      await recipient(o, NEW).expect(200);
    });

    it('СДЭК назначил другой пункт: возвращаем ему прежний и просим сотрудника выбрать', async () => {
      const o = await withWaybill();
      const update = vi.spyOn(provider(), 'updateOrder').mockResolvedValueOnce({ state: 'moved', point: '424-PVZ3' });
      const r = await address(o, 1, { pvzCode: '424-PVZ2' });
      expect(r.status).toBe(400);
      expect(r.body.errors.pvzCode).toMatch(/424-PVZ2 не может принять эту посылку[\s\S]*424-PVZ3/);
      expect(update.mock.calls.map((c) => c[1].to.pvzCode)).toEqual(['424-PVZ2', '424-PVZ1']);
      expect((await shop.load(o.id)).pvzCode).toBe('424-PVZ1');
    });

    it('СДЭК уже принял посылку: статус обновляется, менять поздно; email всё равно меняется', async () => {
      const o = await withWaybill();
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      vi.spyOn(provider(), 'updateOrder').mockResolvedValue({ state: 'taken' });
      const r = await recipient(o, NEW);
      expect([r.status, r.body.message]).toEqual([409, expect.stringMatching(/уже принял отправление 1/)]);
      expect(await card(o)).toMatchObject({ canEditRecipient: false, canEditEmail: true, customer: { name: 'Елена Смирнова' }, shipments: [{ status: 'handed_over', canEditAddress: false }] });
      expect((await recipient(o, NEW)).body.message).toMatch(/Все посылки уже переданы/);
      expect((await address(o, 1, { pvzCode: '424-PVZ2' })).status).toBe(409);
      const t = await told(() => recipient(o, { email: 'anna@example.ru' }).expect(200));
      expect(t.mails.map((m) => m.to)).toEqual(['buyer@example.ru']);
      expect((await order(o)).recipientEmail).toBe('anna@example.ru');
    });

    it('email исправили до оплаты: оплата создаёт новый платёж, и чек уйдёт на новый адрес', async () => {
      const created = await shop.buyer.post('/api/orders').set('Origin', ORIGIN).send({ lines: [{ variantId: shop.va, qty: 1 }], recipient: { name: 'Елена Смирнова', phone: '+7 (999) 123-45-67', email: 'opechatka@example.ru' }, delivery: { [shop.supA.supplierId]: shop.pvz } }).expect(201);
      const { number, confirmationUrl } = created.body;
      const o = { number, id: '', orderId: (await shop.prisma.order.findUniqueOrThrow({ where: { number } })).id };
      const again = async () => (await shop.buyer.post(`/api/orders/${number}/pay`).set('Origin', ORIGIN).send({}).expect(200)).body.confirmationUrl;
      const pays = vi.spyOn(app.get(OrdersService)['payments'], 'createPayment');
      await recipient(o, { name: 'Анна Петрова' }).expect(200);
      expect(await again()).toBe(confirmationUrl);
      await recipient(o, { email: 'anna@example.ru' }).expect(200);
      const fresh = await again();
      expect(fresh).not.toBe(confirmationUrl);
      expect(await again()).toBe(fresh);
      expect(pays.mock.calls.map(([x]) => x.receipt.customer.email)).toEqual(['anna@example.ru']);
    });

    it('email исправили, пока платёжка создавала платёж: покупатель получает ссылку на новый, с чеком на верный адрес', async () => {
      const created = await shop.buyer.post('/api/orders').set('Origin', ORIGIN).send({ lines: [{ variantId: shop.va, qty: 1 }], recipient: { name: 'Елена Смирнова', phone: '+7 (999) 123-45-67', email: 'opechatka@example.ru' }, delivery: { [shop.supA.supplierId]: shop.pvz } }).expect(201);
      const { number } = created.body;
      const { id: orderId } = await shop.prisma.order.update({ where: { number }, data: { confirmationUrl: null } });
      const payments = app.get(OrdersService)['payments'];
      const create = payments.createPayment.bind(payments);
      const pays = vi.spyOn(payments, 'createPayment').mockImplementationOnce(async (x) => {
        const p = await create(x);
        await recipient({ number, id: '', orderId }, { email: 'anna@example.ru' }).expect(200);
        return p;
      });
      const pay = async () => (await shop.buyer.post(`/api/orders/${number}/pay`).set('Origin', ORIGIN).send({}).expect(200)).body.confirmationUrl;
      const url = await pay();
      expect(pays.mock.calls.map(([x]) => x.receipt.customer.email)).toEqual(['opechatka@example.ru', 'anna@example.ru']);
      expect(url).toBe((await pays.mock.results[1]!.value).confirmationUrl);
      expect(await pay()).toBe(url);
      expect(pays).toHaveBeenCalledTimes(2);
    });

    it('приняли ровно во время правки email: он меняется, а посылка уже «передана»', async () => {
      const o = await withWaybill();
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      vi.spyOn(provider(), 'updateOrder').mockResolvedValue({ state: 'taken' });
      await recipient(o, { email: 'anna@example.ru' }).expect(200);
      expect((await order(o)).recipientEmail).toBe('anna@example.ru');
      expect((await shop.load(o.id)).status).toBe('handed_over');
    });

    it('накладную удалили в кабинете СДЭК: она снимается, поставщик оформляет новую уже с новыми данными', async () => {
      const o = await withWaybill();
      vi.spyOn(provider(), 'updateOrder').mockResolvedValue({ state: 'gone' });
      const get = cdek('REMOVED');
      // Только что созданную СДЭК может ещё не видеть — это не удаление
      expect((await recipient(o, NEW)).body.message).toMatch(/пока не видит накладную/);
      expect((await order(o)).recipientName).toBe('Елена Смирнова');
      await shop.prisma.shipment.update({ where: { id: o.id }, data: { waybillAskedAt: new Date(Date.now() - DAY) } });
      await recipient(o, NEW).expect(200);
      expect((await shop.load(o.id)).cdekUuid).toBeNull();
      get.mockRestore();
      vi.restoreAllMocks();
      vi.spyOn(provider(), 'findOrder').mockResolvedValue(null);
      const create = vi.spyOn(provider(), 'createOrder');
      await shop.step(o.id, 'waybill');
      expect(create.mock.calls[0]![0].recipient.name).toBe(NEW.name);
    });

    it('чужой город, способ доставки, пустая улица, отменённый заказ — отказ', async () => {
      const o = await shop.paid({ both: true });
      expect((await address(o, 1, { pvzCode: '44-PVZ1' })).body.message).toMatch(/не найден в городе Казань/);
      expect((await address(o, 1, { cityCode: 44 })).status).toBe(400);
      expect((await address(o, 1, { type: 'courier', street: 'ул. Мира, 1' })).status).toBe(400);
      expect((await address(o, 2, { street: '' })).body.errors).toEqual({ street: 'Укажите улицу и дом' });
      expect((await address(o, 3, { street: 'ул. Мира, 1' })).status).toBe(404);
      expect((await recipient(o, { phone: '12' })).status).toBe(400);
      expect((await shop.load(o.id)).address).toBe('Казань, ул. Ленина, 12 (424-PVZ1)');

      await call(o, 'post', '/shipments/1/cancel', { reason: 'Просьба покупателя' }).expect(200);
      expect((await address(o, 1, { pvzCode: '424-PVZ2' })).status).toBe(409);
      // Второе отправление живо — получателя менять можно
      await recipient(o, NEW).expect(200);
      await call(o, 'post', '/shipments/2/cancel', { reason: 'Просьба покупателя' }).expect(200);
      expect((await recipient(o, { email: 'anna@example.ru' })).status).toBe(409);
      expect(await card(o)).toMatchObject({ canEditRecipient: false, canEditEmail: false });
    });

    it('одна посылка уже в пути: меняется только вторая; письмо одно на обе', async () => {
      const o = await withWaybill({ both: true });
      const b = await second(o);
      await stepB(b.id, 'confirm', 'pack', 'waybill');
      const update = vi.spyOn(provider(), 'updateOrder');
      expect((await told(() => recipient(o, { name: NEW.name }).expect(200))).mails).toHaveLength(1);
      expect(update).toHaveBeenCalledTimes(2);

      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      await app.get(ShippingService).sync(o.id);
      update.mockClear();
      const t = await told(() => recipient(o, { phone: NEW.phone }).expect(200));
      expect(update.mock.calls.map((c) => c[0])).toEqual([(await second(o)).cdekUuid]);
      expect([t.mails.length, t.notices.length]).toEqual([1, 0]);
    });

    it('первую накладную СДЭК изменил, на второй замолчал: в первой снова прежние данные', async () => {
      const o = await withWaybill({ both: true });
      await stepB((await second(o)).id, 'confirm', 'pack', 'waybill');
      const held = new Map<string, DeliveryDestination>();
      const update = vi.spyOn(provider(), 'updateOrder').mockImplementation(async (uuid, d) => {
        if (uuid !== (await shop.load(o.id)).cdekUuid) throw DOWN();
        held.set(uuid, d);
        return { state: 'updated' };
      });
      expect((await recipient(o, NEW)).status).toBe(502);
      expect([...held.values()].map((d) => d.recipient.name)).toEqual(['Елена Смирнова']);
      expect(update).toHaveBeenCalledTimes(3);
      expect((await order(o)).recipientName).toBe('Елена Смирнова');
    });
  });

  describe('правка и накладная одновременно: в СДЭК не остаются прежние данные', () => {
    it('накладную создают прямо сейчас — правка ждёт, потом меняет и её', async () => {
      const o = await shop.paid();
      await shop.step(o.id, 'confirm', 'pack');
      const original = provider().createOrder.bind(provider());
      let during: number | undefined;
      vi.spyOn(provider(), 'createOrder').mockImplementation(async (input) => {
        const r = await recipient(o, NEW);
        during = r.status;
        return original(input);
      });
      await shop.step(o.id, 'waybill');
      expect(during).toBe(409);
      expect((await order(o)).recipientName).toBe('Елена Смирнова');
      const update = vi.spyOn(provider(), 'updateOrder');
      await recipient(o, NEW).expect(200);
      expect(update.mock.calls[0]![1].recipient.name).toBe(NEW.name);
    });

    it('поставщик открыл заказ до правки, а накладную создал после: в ней новые данные', async () => {
      const o = await shop.paid();
      await shop.step(o.id, 'confirm', 'pack');
      const opened = await shop.prisma.shipment.findUniqueOrThrow({ where: { id: o.id }, include: { items: true, order: true, supplier: true } });
      await recipient(o, NEW).expect(200);
      const create = vi.spyOn(provider(), 'createOrder');
      await app.get(ShippingService).waybill(opened);
      expect(create.mock.calls[0]![0].recipient.name).toBe(NEW.name);
    });

    it('накладная появилась, пока СДЭК отвечал о другой посылке: правка не сохраняется наполовину', async () => {
      const o = await withWaybill({ both: true });
      const b = await second(o);
      await stepB(b.id, 'confirm', 'pack');
      const original = provider().updateOrder.bind(provider());
      const sent: string[] = [];
      vi.spyOn(provider(), 'updateOrder').mockImplementation(async (uuid, d) => {
        if (!sent.length) await stepB(b.id, 'waybill');
        sent.push(d.recipient.name);
        return original(uuid, d);
      });
      expect((await recipient(o, NEW)).body.message).toMatch(/Накладная отправления 2 только что изменилась/);
      expect(sent).toEqual([NEW.name, 'Елена Смирнова']);
      expect((await order(o)).recipientName).toBe('Елена Смирнова');
    });

    it('ответ о создании не дошёл, потом данные изменили: найденный по номеру заказ получает новые', async () => {
      const o = await shop.paid();
      await shop.step(o.id, 'confirm', 'pack');
      const original = provider().createOrder.bind(provider());
      const create = vi.spyOn(provider(), 'createOrder').mockImplementationOnce(async (input) => {
        await original(input);
        throw DOWN();
      });
      const waybill = () => shop.supA.agent.post(`/api/supplier/orders/${o.id}/waybill`).set('Origin', ORIGIN).send({});
      expect((await waybill()).status).toBe(502);
      expect((await recipient(o, NEW)).status).toBe(409);
      await shop.prisma.shipment.update({ where: { id: o.id }, data: { waybillAskedAt: new Date(Date.now() - 120_000) } });
      await recipient(o, NEW).expect(200);

      const update = vi.spyOn(provider(), 'updateOrder').mockResolvedValueOnce({ state: 'pending' });
      expect((await waybill()).status).toBe(409);
      expect((await shop.load(o.id)).cdekUuid).toBeNull();
      await waybill().expect(200);
      expect(create).toHaveBeenCalledTimes(1);
      expect(update.mock.calls.map((c) => c[1].recipient.name)).toEqual([NEW.name, NEW.name]);
      expect((await shop.load(o.id)).cdekUuid).toBe(update.mock.calls[0]![0]);
    });

    it('двое сотрудников сразу: второй получает отказ, в СДЭК и в заказе — данные первого', async () => {
      const o = await withWaybill();
      let other: { status: number; body: { message: string } } | undefined;
      const update = vi.spyOn(provider(), 'updateOrder').mockImplementation(async () => {
        other ??= await recipient(o, { name: 'Второй Сотрудник' });
        return { state: 'updated' };
      });
      await recipient(o, NEW).expect(200);
      expect(other).toMatchObject({ status: 409, body: { message: expect.stringMatching(/меняет другой сотрудник/) } });
      expect(update.mock.calls.map((c) => c[1].recipient.name)).toEqual([NEW.name]);
      expect((await order(o)).recipientName).toBe(NEW.name);
    });
  });

  describe('письмо ещё раз', () => {
    const resend = (o: O, id: string) => call(o, 'post', `/letters/${id}/resend`);
    const letters = async (o: O): Promise<{ id: string; no: number | null; title: string }[]> => (await card(o)).letters;

    it('уходит только на нынешний email, поставщик и поддержка о нём не узнают; второй раз подряд — отказ', async () => {
      const o = await withWaybill();
      cdek('ACCEPTED_AT_PICK_UP_POINT');
      await app.get(ShippingService).sync(o.id);
      await recipient(o, { email: 'anna@example.ru' }).expect(200);
      const list = await letters(o);
      // «Передан» уже неправда: посылка ждёт в пункте
      expect(list.map((l) => [l.no, l.title])).toEqual([[null, 'Заказ оплачен'], [1, 'Посылка ждёт в пункте выдачи']]);
      const event = await shop.prisma.shipmentEvent.findUniqueOrThrow({ where: { id: list[1]!.id } });

      const t = await told(() => resend(o, list[1]!.id).expect(200));
      expect(t.mails.map((m) => m.to)).toEqual(['anna@example.ru']);
      expect(t.mails[0]!.text).toMatch(/ул\. Ленина, 12 \(424-PVZ1\)/);
      expect([t.notices.length, t.support]).toEqual([0, 0]);
      expect(await shop.prisma.shipmentEvent.findUniqueOrThrow({ where: { id: event.id } })).toEqual(event);

      const twice = await told(async () => expect((await resend(o, list[1]!.id)).status).toBe(429));
      expect(twice.mails).toEqual([]);
      // «Заказ оплачен» ещё раз — поставщикам о заказе второй раз не говорим
      const paid = await told(() => resend(o, 'paid').expect(200));
      expect([paid.mails.length, paid.notices.length]).toEqual([1, 0]);
      // Обещанная дата прошла: повторять обещание нельзя
      await shop.prisma.shipment.update({ where: { id: o.id }, data: { eta: new Date(Date.now() - DAY) } });
      expect((await letters(o)).map((l) => l.id)).toEqual([list[1]!.id]);
    });

    it('неактуальное, несказанное и чужое письмо не отправить; всё вручено — «оплачен» уже не предлагаем', async () => {
      const o = await withWaybill();
      const mail = vi.spyOn(app.get(MailTemplatesService), 'later');
      cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
      const shipping = app.get(ShippingService);
      await shipping.sync(o.id);
      const handed = (await letters(o))[1]!;
      expect(handed.title).toBe('Посылка передана в СДЭК');
      cdek('DELIVERED');
      await shipping.sync(o.id);
      mail.mockClear();
      expect((await letters(o)).map((l) => l.title)).toEqual(['Посылка вручена']);
      expect((await resend(o, handed.id)).status).toBe(409);
      expect((await resend(o, 'paid')).status).toBe(409);
      expect((await resend(o, randomUUID())).status).toBe(409);

      // О событии ещё не сказали: письмо отправит сама очередь, иначе их было бы два
      const delivered = (await letters(o))[0]!;
      await shop.prisma.shipmentEvent.update({ where: { id: delivered.id }, data: { notifiedAt: null } });
      expect((await resend(o, delivered.id)).status).toBe(409);
      expect(mail).not.toHaveBeenCalled();
      await shop.prisma.shipmentEvent.update({ where: { id: delivered.id }, data: { notifiedAt: new Date() } });
      expect((await resend(await shop.paid(), delivered.id)).status).toBe(409);
    });

    it('возврат: предлагается письмо о нынешнем шаге заявки', async () => {
      const o = await shop.paid();
      const { items } = await shop.load(o.id);
      await shop.prisma.shipment.update({ where: { id: o.id }, data: { status: 'delivered', deliveredAt: new Date(Date.now() - DAY), handedOverAt: new Date(Date.now() - 3 * DAY) } });
      await shop.buyer.post(`/api/orders/${o.number}/shipments/1/return`).set('Origin', ORIGIN).send({ kind: 'fit', items: [{ itemId: items[0]!.id, qty: 1 }], reason: 'Не подошёл размер' }).expect(200);
      const rr = await shop.prisma.returnRequest.findFirstOrThrow();
      const decide = (action: string, body: object) => call(o, 'post', `/returns/${rr.id}/${action}`, body).expect(200);
      expect(await letters(o)).toEqual([]);
      await decide('approve', { method: 'cdek', address: 'Тверь, Возвратная 7', note: '' });
      const [address] = await letters(o);
      const t = await told(() => resend(o, address!.id).expect(200));
      expect(t.mails[0]!.text).toMatch(/Тверь, Возвратная 7/);
      expect(t.notices).toEqual([]);
      await decide('refund', {});
      expect((await letters(o)).map((l) => l.title)).toEqual(['Деньги за возврат отправлены']);
      expect((await resend(o, address!.id)).status).toBe(409);
    });
  });

  it('статус из СДЭК: новое — один раз и с письмом, без накладной и при молчании — отказ, отменённой — повтор удаления', async () => {
    const o = await shop.paid();
    const refresh = () => call(o, 'post', '/shipments/1/refresh');
    expect((await refresh()).status).toBe(400);
    await shop.step(o.id, 'confirm', 'pack', 'waybill');
    const get = vi.spyOn(provider(), 'getOrder').mockRejectedValue(DOWN());
    expect((await refresh()).status).toBe(502);
    get.mockRestore();
    cdek('RECEIVED_AT_SHIPMENT_WAREHOUSE');
    let t = await told(async () => expect((await refresh()).body.shipments[0].status).toBe('handed_over'));
    expect(t.mails).toHaveLength(1);
    t = await told(() => refresh().expect(200));
    expect(t.mails).toEqual([]);
    expect((await card(o)).log.filter((l: { title: string }) => l.title === 'Статус запрошен в СДЭК').map((l: { text: string }) => l.text)).toEqual(['Не изменился: «Передан в СДЭК»', '«Упакован» → «Передан в СДЭК»']);
    for (let i = 0; i < 3; i++) await refresh().expect(200);
    expect((await refresh()).status).toBe(429);
    vi.restoreAllMocks();

    const c = await withWaybill();
    cdek('CREATED');
    const remove = vi.spyOn(provider(), 'deleteOrder').mockRejectedValue(DOWN());
    await call(c, 'post', '/shipments/1/cancel', { reason: 'Просьба покупателя' }).expect(200);
    remove.mockClear().mockResolvedValue('removed');
    await call(c, 'post', '/shipments/1/refresh').expect(200);
    expect(remove).toHaveBeenCalledTimes(1);
    expect((await shop.load(c.id)).cdekRemovedAt).not.toBeNull();
  });

  it('заметки видят только сотрудники; удаляются вместе с аккаунтом, в выгрузку покупателя не попадают', async () => {
    const o = await shop.paid();
    const text = 'Просил не звонить до обеда';
    expect((await call(o, 'post', '/notes', { text: '  ' })).status).toBe(400);
    expect((await call(o, 'post', '/notes', { text: 'я'.repeat(2001) })).status).toBe(400);
    const r = await call(o, 'post', '/notes', { text }).expect(200);
    expect(r.body.notes).toEqual([{ id: expect.any(String), text, at: expect.any(String), author: 'admin@example.ru' }]);
    for (const [who, path] of [[shop.buyer, `/api/orders/${o.number}`], [shop.supA.agent, `/api/supplier/orders/${o.id}`], [shop.buyer, '/api/me/export']] as const) {
      expect(JSON.stringify((await who.get(path).expect(200)).body), path).not.toContain(text);
    }
    // В журнале — что заметка добавлена, а не её текст
    expect((await card(o)).log[0]).toMatchObject({ title: 'Добавлена заметка', text: '' });

    await shop.prisma.shipment.update({ where: { id: o.id }, data: { status: 'delivered', deliveredAt: new Date(Date.now() - 30 * DAY) } });
    await shop.buyer.post('/api/me/delete').set('Origin', ORIGIN).send({ password: PASSWORD }).expect(200);
    expect(await shop.prisma.orderNote.count()).toBe(0);
    expect((await call(o, 'post', '/notes', { text })).status).toBe(400);
    expect((await recipient(o, { email: 'anna@example.ru' })).status).toBe(400);
    expect((await call(o, 'post', '/letters/paid/resend')).status).toBe(400);
    expect(await card(o)).toMatchObject({ canEditEmail: false, canNote: false, notes: [], letters: [] });
  });

  describe('журнал', () => {
    const delivered = async () => {
      const o = await shop.paid();
      await shop.prisma.shipment.update({ where: { id: o.id }, data: { status: 'delivered', deliveredAt: new Date(Date.now() - DAY), handedOverAt: new Date(Date.now() - 3 * DAY) } });
      return o;
    };
    const asked = async () => {
      const o = await delivered();
      await shop.buyer.post(`/api/orders/${o.number}/shipments/1/return`).set('Origin', ORIGIN).send({ kind: 'fit', items: [{ itemId: o.item.id, qty: 1 }], reason: 'Не подошёл размер' }).expect(200);
      return { ...o, returnId: (await shop.prisma.returnRequest.findFirstOrThrow({ orderBy: { createdAt: 'desc' } })).id };
    };
    /** Возврат, который ждёт платёжку */
    const waiting = async (lastError: string) => {
      const o = await delivered();
      const payments = app.get(OrdersService).payments;
      const create = vi.spyOn(payments, 'createRefund').mockRejectedValueOnce(DOWN());
      await call(o, 'post', '/shipments/1/refund', { requestId: randomUUID(), items: [{ itemId: o.item.id, qty: 1 }], reason: 'Брак шва' }).expect(200);
      create.mockRestore();
      const r = await shop.prisma.refund.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
      await shop.prisma.refund.update({ where: { id: r.id }, data: { lastError } });
      return { ...o, refundId: r.id };
    };
    type Row = { path: string; make: () => Promise<O & Record<string, unknown>>; to: (o: any) => string; body?: (o: any) => object; action: string; text: RegExp };
    /** Каждый маршрут, который что-то меняет в заказе, — со своей строкой журнала */
    const ACTIONS: Row[] = [
      { path: 'POST :number/shipments/:no/cancel', make: () => shop.paid(), to: () => '/shipments/1/cancel', body: () => ({ reason: 'Просьба покупателя' }), action: 'order.cancel.admin', text: /Отправление отменено.*Просьба покупателя/ },
      { path: 'POST :number/shipments/:no/partial-settled', make: delivered, to: () => '/shipments/1/partial-settled', action: 'order.partial.settled', text: /возвращать нечего/ },
      { path: 'POST :number/shipments/:no/refund', make: delivered, to: () => '/shipments/1/refund', body: (o) => ({ requestId: randomUUID(), items: [{ itemId: o.item.id, qty: 1 }], withDelivery: true, reason: 'Брак шва' }), action: 'order.refund.admin', text: /Оформлен возврат денег.*₽, 1 вещь, с доставкой. Причина: Брак шва/ },
      { path: 'POST :number/returns/:id/approve', make: asked, to: (o) => `/returns/${o.returnId}/approve`, body: () => ({ method: 'cdek', address: 'Тверь, Возвратная 7', note: '' }), action: 'return.approve', text: /Возврат согласован.*Через СДЭК/ },
      { path: 'POST :number/returns/:id/reject', make: asked, to: (o) => `/returns/${o.returnId}/reject`, body: () => ({ reason: 'Есть следы носки' }), action: 'return.reject', text: /В возврате отказано.*Есть следы носки/ },
      { path: 'POST :number/returns/:id/refund', make: asked, to: (o) => `/returns/${o.returnId}/refund`, body: () => ({}), action: 'return.refund', text: /Решено вернуть деньги.*4.000/ },
      { path: 'POST :number/refunds/:id/retry', make: () => waiting('таймаут'), to: (o) => `/refunds/${o.refundId}/retry`, action: 'order.refund.retry', text: /отправлен повторно.*4.000/ },
      { path: 'POST :number/refunds/:id/resolve', make: () => waiting(HELD), to: (o) => `/refunds/${o.refundId}/resolve`, body: () => ({ returned: true }), action: 'order.refund.settled', text: /уже вернули в кабинете/ },
      { path: 'POST :number/refunds/:id/resolve', make: () => waiting(HELD), to: (o) => `/refunds/${o.refundId}/resolve`, body: () => ({ returned: false }), action: 'order.refund.send', text: /после проверки кабинета/ },
      { path: 'POST :number/sync-payment', make: () => shop.paid(), to: () => '/sync-payment', action: 'order.payment.sync', text: /Оплата проверена/ },
      { path: 'PUT :number/recipient', make: () => shop.paid(), to: () => '/recipient', body: () => ({ name: NEW.name }), action: 'order.recipient.update', text: /имя: Елена Смирнова → Анна Петрова/ },
      { path: 'PUT :number/shipments/:no/address', make: () => shop.paid(), to: () => '/shipments/1/address', body: () => ({ pvzCode: '424-PVZ2' }), action: 'order.address.update', text: /Было: Казань, ул\. Ленина, 12 \(424-PVZ1\)\. Стало: Казань, пр-т Мира, 45 \(424-PVZ2\)/ },
      { path: 'POST :number/shipments/:no/refresh', make: () => withWaybill(), to: () => '/shipments/1/refresh', action: 'order.delivery.sync', text: /Статус запрошен в СДЭК/ },
      { path: 'POST :number/letters/:id/resend', make: () => shop.paid(), to: () => '/letters/paid/resend', action: 'order.letter.resend', text: /«Заказ оплачен» на buyer@example\.ru/ },
      { path: 'POST :number/notes', make: () => shop.paid(), to: () => '/notes', body: () => ({ text: 'Просил не звонить' }), action: 'order.note.add', text: /Добавлена заметка/ },
    ];

    it('каждое действие есть в журнале: одна строка с автором и номером заказа, в карточке — словами', async () => {
      const routes = Object.getOwnPropertyNames(AdminOrdersController.prototype)
        .map((n) => (AdminOrdersController.prototype as unknown as Record<string, object>)[n]!)
        .filter((f) => [RequestMethod.POST, RequestMethod.PUT, RequestMethod.PATCH, RequestMethod.DELETE].includes(Reflect.getMetadata(METHOD_METADATA, f)))
        .map((f) => `${RequestMethod[Reflect.getMetadata(METHOD_METADATA, f)]} ${Reflect.getMetadata(PATH_METADATA, f)}`);
      expect([...new Set(ACTIONS.map((a) => a.path))].sort()).toEqual(routes.sort());

      const admin = await shop.prisma.user.findUniqueOrThrow({ where: { email: 'admin@example.ru' } });
      await shop.prisma.productVariant.updateMany({ data: { stock: 99 } });
      for (const a of ACTIONS) {
        // Заказов здесь больше, чем один покупатель может оформить за час
        await app.get(RedisService).client.flushdb();
        const o = await a.make();
        const before = await shop.prisma.auditLog.findMany({ select: { id: true } });
        const r = await call(o, a.path.startsWith('PUT') ? 'put' : 'post', a.to(o), a.body?.(o) ?? {});
        expect(r.status, `${a.path}: ${JSON.stringify(r.body.message)}`).toBe(200);
        const rows = await shop.prisma.auditLog.findMany({ where: { id: { notIn: before.map((x) => x.id) } } });
        expect(rows, a.path).toEqual([expect.objectContaining({ action: a.action, actorId: admin.id, data: expect.objectContaining({ number: o.number }) })]);
        const [line] = r.body.log;
        expect(line, a.path).toMatchObject({ id: rows[0]!.id, who: 'admin@example.ru' });
        expect(`${line.title} ${line.text}`, a.path).toMatch(a.text);
      }
    });

    it('отказ платёжки — тоже в журнале, у возврата из карточки и у заявки', async () => {
      const o = await asked();
      vi.spyOn(app.get(OrdersService).payments, 'createRefund').mockRejectedValue(new ExternalRefused('ЮKassa: Недостаточно денег', 400, 'ЮKassa: Недостаточно денег'));
      await call(o, 'post', `/returns/${o.returnId}/refund`, {}).expect(502);
      await call(o, 'post', '/shipments/1/refund', { requestId: randomUUID(), items: [{ itemId: o.item.id, qty: 1 }], reason: 'Брак шва' }).expect(502);
      expect((await card(o)).log.map((l: { title: string; text: string }) => `${l.title}: ${l.text}`)).toEqual([
        expect.stringMatching(/^Платёжный сервис отклонил возврат: .*Недостаточно денег/),
        expect.stringMatching(/^Оформлен возврат денег/),
        expect.stringMatching(/^Платёжный сервис отклонил возврат по заявке: .*Недостаточно денег/),
        expect.stringMatching(/^Решено вернуть деньги по заявке/),
      ]);
    });

    it('в карточке — действия сотрудников и поставщика с этим заказом и ни строки о чужом', async () => {
      const o = await withWaybill();
      const other = await withWaybill();
      await shop.supA.agent.post('/api/supplier/orders/print/act').set('Origin', ORIGIN).send({ ids: [o.id] }).expect(200);
      await shop.supA.agent.post('/api/supplier/orders/print/act').set('Origin', ORIGIN).send({ ids: [other.id] }).expect(200);
      await call(other, 'post', '/notes', { text: 'Чужая заметка' }).expect(200);
      await shop.prisma.auditLog.create({ data: { action: 'shipment.confirmed', entity: 'shipment', entityId: o.id, data: { via: 'partner_api', key: 'секрет' } } });
      await shop.prisma.auditLog.create({ data: { action: 'order.новое', entity: 'order', entityId: o.orderId, data: { raw: 'сырое' } } });
      const { log } = await card(o);
      expect(log.map((l: { who: string; no: number | null; title: string }) => [l.who, l.no, l.title])).toEqual([
        ['аккаунт удалён', null, 'Другое действие с заказом'],
        ['API поставщика', 1, 'Поставщик подтвердил заказ'],
        ['a@sup.ru', 1, 'Поставщик распечатал акт для СДЭК'],
        ['a@sup.ru', 1, 'Поставщик создал накладную СДЭК'],
        ['a@sup.ru', 1, 'Поставщик упаковал заказ'],
        ['a@sup.ru', 1, 'Поставщик подтвердил заказ'],
      ]);
      expect(JSON.stringify(log)).not.toMatch(/секрет|сырое|partner_api/);
    });

    it('права: поддержке можно всё, кроме общего журнала; остальным ролям, покупателю и поставщику — ничего', async () => {
      const o = await shop.paid();
      const staff = async (role: 'support' | 'moderator' | 'editor' | 'stylist') => {
        const a = await makeUser(app, `${role}@example.ru`, 'admin');
        await shop.prisma.user.update({ where: { email: `${role}@example.ru` }, data: { staffRole: role } });
        return a;
      };
      const calls = [['put', '/recipient', { name: NEW.name }], ['put', '/shipments/1/address', { pvzCode: '424-PVZ2' }], ['post', '/shipments/1/refresh', {}], ['post', '/letters/paid/resend', {}], ['post', '/notes', { text: 'Просил не звонить' }]] as const;
      for (const who of [shop.buyer, shop.supA.agent, await staff('moderator'), await staff('editor'), await staff('stylist')]) {
        for (const [m, path, body] of calls) expect((await call(o, m, path, body, who)).status, path).toBe(403);
        expect((await who.get(`/api/admin/orders/${o.number}`)).status).toBe(403);
      }
      expect((await order(o)).recipientName).toBe('Елена Смирнова');
      const support = await staff('support');
      for (const [m, path, body] of calls) expect((await call(o, m, path, body, support)).status, path).toBe(path.endsWith('refresh') ? 400 : 200);
      expect((await card(o, support)).log.map((l: { who: string }) => l.who)).toEqual(Array(4).fill('support@example.ru'));
      expect((await support.get('/api/admin/system/audit')).status).toBe(403);
    });
  });

  it('пока правка ждала СДЭК, заказ отменили: сохранять нечего', async () => {
    const o = await withWaybill();
    cdek('CREATED');
    vi.spyOn(provider(), 'updateOrder').mockImplementationOnce(async () => {
      await call(o, 'post', '/shipments/1/cancel', { reason: 'Просьба покупателя' }).expect(200);
      return { state: 'updated' };
    });
    expect((await recipient(o, NEW)).status).toBe(409);
    expect((await order(o)).recipientName).toBe('Елена Смирнова');
  });

  it('сервер упал после правки: письмо досылается один раз, сколько бы посылок ни было', async () => {
    const o = await shop.paid({ both: true });
    const announce = vi.spyOn(app.get(ShipmentNewsService), 'announce').mockResolvedValueOnce(undefined);
    await recipient(o, NEW).expect(200);
    announce.mockRestore();
    const t = await told(() => app.get(ShipmentNewsService).sweep(new Date(Date.now() + 5 * 60_000)));
    expect(t.mails.map((m) => m.subject)).toEqual([expect.stringMatching(/изменены данные получателя/)]);
  });
});
