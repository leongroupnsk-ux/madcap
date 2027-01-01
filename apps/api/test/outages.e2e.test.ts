import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import type { INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalRefused, ExternalUnavailable } from '../src/common/external';
import { MailRejected, MailService } from '../src/common/mail.service';
import { PrismaService } from '../src/common/prisma.service';
import { uploadDir } from '../src/common/upload';
import { config } from '../src/config';
import { DeliveryService } from '../src/delivery/delivery.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OrdersService } from '../src/orders/orders.service';
import { RefundsService } from '../src/orders/refunds.service';
import { ReturnsService } from '../src/orders/returns.service';
import { ShippingService } from '../src/orders/shipping.service';
import type { FakePaymentsProvider } from '../src/payments/fake.provider';
import { ORIGIN, agent, bootApp, jpeg, mails, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

const KAZAN = 424;
const HOUR = 3_600_000;
const down = () => new ExternalUnavailable('Платёжный сервис временно недоступен', 'таймаут');
const refuse = (status = 400) => new ExternalRefused('Платёжный сервис отклонил возврат', status, 'Недостаточно денег на счёте магазина');

/** Сбои платёжки, СДЭК и почты посреди работы с заказом: деньги не теряются и не уходят дважды */
describe('сбои внешних сервисов', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let orders: OrdersService;
  let refunds: RefundsService;
  let fake: FakePaymentsProvider;
  let admin: Agent;
  let buyer: Agent;
  let supA: { agent: Agent; supplierId: string };
  let supB: { agent: Agent; supplierId: string };
  let va: string;
  let vb: string;

  beforeAll(async () => {
    config.alertEmail = 'alerts@example.ru';
    app = await bootApp();
    prisma = app.get(PrismaService);
    orders = app.get(OrdersService);
    refunds = app.get(RefundsService);
    fake = orders.payments as FakePaymentsProvider;
  });
  afterAll(async () => {
    config.alertEmail = '';
    await app.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function product(supplierId: string, title: string, price: number) {
    const brand = await prisma.brand.upsert({ where: { name: 'МедТекс' }, update: {}, create: { name: 'МедТекс', slug: 'medteks' } });
    const cat = await prisma.category.findFirstOrThrow({ where: { slug: 'kostyumy' } });
    const color = await prisma.color.findFirstOrThrow();
    const p = await prisma.product.create({
      data: {
        supplierId, brandId: brand.id, categoryId: cat.id, title, slug: `${title}-${randomUUID()}`, gender: 'unisex', moderationStatus: 'published', publishedAt: new Date(),
        variants: { create: [{ sku: `${title}-M`, size: 'M', colorId: color.id, price: price * 100, stock: 9, weightG: 500 }] },
      },
      include: { variants: true },
    });
    return p.variants[0].id;
  }

  beforeEach(async () => {
    await resetDb(app);
    admin = await makeUser(app, 'admin@example.ru', 'admin');
    supA = await makeSupplier(app, admin, 'a@sup.ru', '7707083893');
    supB = await makeSupplier(app, admin, 'b@sup.ru', '7736050003');
    await prisma.supplier.update({ where: { id: supA.supplierId }, data: { payoutStatus: 'active', yookassaAccountId: 'acc-a', commissionBp: 1000 } });
    await prisma.supplier.update({ where: { id: supB.supplierId }, data: { payoutStatus: 'active', yookassaAccountId: 'acc-b', commissionBp: 1500, cdekCityCode: 137, warehouseAddress: 'Санкт-Петербург' } });
    va = await product(supA.supplierId, 'Костюм', 4000);
    vb = await product(supB.supplierId, 'Халат', 3000);
    buyer = await makeUser(app, 'buyer@example.ru');
  });

  const order = async () => {
    const res = await buyer.post('/api/orders').set('Origin', ORIGIN).send({
      lines: [{ variantId: va, qty: 2 }, { variantId: vb, qty: 1 }],
      recipient: { name: 'Елена Смирнова', phone: '+7 (999) 123-45-67', email: 'buyer@example.ru' },
      delivery: {
        [supA.supplierId]: { type: 'pvz', cityCode: KAZAN, city: 'Казань', pvzCode: '424-PVZ1', pvzAddress: 'ул. Ленина, 12' },
        [supB.supplierId]: { type: 'courier', cityCode: KAZAN, city: 'Казань', street: 'ул. Баумана, 5', flat: '12' },
      },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const o = await prisma.order.findUniqueOrThrow({ where: { number: res.body.number } });
    return { number: o.number, id: o.id, total: o.total, payment: (res.body.confirmationUrl as string).split('/pay/test/')[1] };
  };
  const settle = (payment: string) => agent(app).post(`/api/payments/test/${payment}`).set('Origin', ORIGIN).send({ result: 'card' }).expect(200);
  const paid = async () => {
    const o = await order();
    await settle(o.payment);
    return o;
  };
  const webhook = (event: string, object: object) => agent(app).post('/api/payments/webhook').send({ type: 'notification', event, object }).expect(200);
  const shipmentOf = (supplierId: string) => prisma.shipment.findFirstOrThrow({ where: { supplierId }, include: { items: true } });
  const reject = async (sup = supA) => sup.agent.post(`/api/supplier/orders/${(await shipmentOf(sup.supplierId)).id}/reject`).set('Origin', ORIGIN).send({ reason: 'Нет в наличии' }).expect(200);
  /** Срок следующей попытки подошёл */
  const due = () => prisma.refund.updateMany({ where: { status: 'pending' }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
  const paidOut = async (supplierId: string) => (await prisma.payout.aggregate({ where: { supplierId }, _sum: { transferred: true } }))._sum.transferred;
  const sentRefunds = async (payment: string) => (await fake.load(payment)).refunds;
  const form = async (extra: object = {}) => {
    const s = await shipmentOf(supB.supplierId);
    return { requestId: randomUUID(), items: [{ itemId: s.items[0].id, qty: 1 }], withDelivery: false, reason: 'Брак шва', ...extra };
  };
  const manual = (number: string, body: object) => admin.post(`/api/admin/orders/${number}/shipments/2/refund`).set('Origin', ORIGIN).send(body);

  describe('возвраты денег', () => {
    it('платёжка лежит при отмене: отправление отменено, возврат ждёт и уходит сам, один раз', async () => {
      const o = await paid();
      const createRefund = vi.spyOn(fake, 'createRefund').mockRejectedValue(down());
      await reject();
      const s = await shipmentOf(supA.supplierId);
      expect(s.status).toBe('rejected');
      const r = await prisma.refund.findFirstOrThrow();
      expect(r).toMatchObject({ status: 'pending', attempts: 1, lastError: 'таймаут', shipmentId: s.id, amount: s.goodsTotal + s.deliveryPrice });
      // Срок не подошёл — не дёргаем; подошёл — пробуем, и снова мимо
      expect(await refunds.sweep()).toMatchObject({ due: 0 });
      await due();
      expect(await refunds.sweep()).toMatchObject({ due: 1, done: 0 });
      createRefund.mockRestore();
      await due();
      expect(await refunds.sweep()).toMatchObject({ due: 1, done: 1 });
      expect(await prisma.refund.findFirstOrThrow()).toMatchObject({ status: 'succeeded', lastError: null, nextAttemptAt: null });
      expect(await sentRefunds(o.payment)).toHaveLength(1);
      expect(await paidOut(supA.supplierId)).toBe(0);
      expect(await refunds.sweep(new Date(Date.now() + 48 * HOUR))).toMatchObject({ due: 0 });
    });

    it('ответ платёжки потерялся: возврат находится в её списке, а без списка повтор идёт с тем же ключом', async () => {
      const o = await paid();
      const real = fake.createRefund.bind(fake);
      const lost = vi.spyOn(fake, 'createRefund').mockImplementation(async (x) => {
        await real(x);
        throw down();
      });
      await reject(supA);
      await reject(supB);
      expect(await prisma.refund.count({ where: { status: 'pending' } })).toBe(2);
      expect(await sentRefunds(o.payment)).toHaveLength(2);
      // Список не ответил — первый повторяется с прежним ключом. У второго ключ уже истёк: только поиск
      const [first, second] = await prisma.refund.findMany({ orderBy: { createdAt: 'asc' } });
      await prisma.refund.update({ where: { id: second.id }, data: { firstAttemptAt: new Date(Date.now() - 25 * HOUR) } });
      lost.mockClear();
      lost.mockImplementation(real);
      vi.spyOn(fake, 'listRefunds').mockRejectedValueOnce(down());
      expect(await refunds.send(first.id)).toMatchObject({ result: 'done' });
      await due();
      expect(await refunds.sweep()).toMatchObject({ due: 1, done: 1 });
      expect(lost.mock.calls.map(([x]) => x.idempotenceKey)).toEqual([first.idempotenceKey]);
      expect(await sentRefunds(o.payment)).toHaveLength(2);
      expect(await prisma.refund.count({ where: { status: 'succeeded' } })).toBe(2);
      expect((await buyer.get(`/api/orders/${o.number}`)).body.refunded).toBe(o.total);
    });

    it('отказ при отмене заказа: деньги не забываем — новый ключ, письмо дежурному, кнопка «Повторить»', async () => {
      const o = await paid();
      const spy = vi.spyOn(fake, 'createRefund').mockRejectedValueOnce(refuse());
      await reject();
      const r = await prisma.refund.findFirstOrThrow();
      expect(r).toMatchObject({ status: 'pending', generation: 1, lastError: 'Недостаточно денег на счёте магазина' });
      expect(r.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now() + 30 * 60_000);
      expect(mails(app).some((m) => m.subject.includes('Возврат по заказу') || m.text.includes('Возврат по заказу'))).toBe(true);
      const view = (await admin.get(`/api/admin/orders/${o.number}`)).body;
      expect(view.refunds[0]).toMatchObject({ status: 'pending', lastError: 'Недостаточно денег на счёте магазина' });
      expect((await buyer.post(`/api/admin/orders/${o.number}/refunds/${r.id}/retry`).set('Origin', ORIGIN)).status).toBe(403);
      const after = await admin.post(`/api/admin/orders/${o.number}/refunds/${r.id}/retry`).set('Origin', ORIGIN).expect(200);
      expect(after.body.refunds[0]).toMatchObject({ status: 'succeeded' });
      expect(spy.mock.calls.map(([x]) => x.idempotenceKey)).toEqual([r.idempotenceKey, `${r.idempotenceKey}#1`]);
      expect((await admin.post(`/api/admin/orders/${o.number}/refunds/${r.id}/retry`).set('Origin', ORIGIN)).status).toBe(400);
      expect(await prisma.payout.count({ where: { kind: 'refund' } })).toBe(1);
    });

    it('возврат из админки: отказ отменяет решение, та же форма проходит после исправления', async () => {
      const o = await paid();
      const before = await paidOut(supB.supplierId);
      const body = await form();
      vi.spyOn(fake, 'createRefund').mockRejectedValueOnce(refuse());
      const bad = await manual(o.number, body);
      expect(bad.status).toBe(502);
      expect(bad.body.message).toMatch(/Недостаточно денег/);
      expect((await shipmentOf(supB.supplierId)).items[0].returnedQty).toBe(0);
      expect(await prisma.refund.findFirstOrThrow()).toMatchObject({ status: 'canceled' });
      expect(await paidOut(supB.supplierId)).toBe(before);

      await manual(o.number, body).expect(200);
      expect((await shipmentOf(supB.supplierId)).items[0].returnedQty).toBe(1);
      expect(await paidOut(supB.supplierId)).toBe(0);
      expect(await sentRefunds(o.payment)).toHaveLength(1);
    });

    it('форма отправлена дважды — возврат один; с другими данными — отказ', async () => {
      const o = await paid();
      const body = await form();
      const both = await Promise.all([manual(o.number, body), manual(o.number, body)]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      expect(await prisma.refund.count()).toBe(1);
      expect(await sentRefunds(o.payment)).toHaveLength(1);
      expect(await prisma.auditLog.count({ where: { action: 'order.refund.admin' } })).toBe(1);
      expect((await manual(o.number, { ...body, withDelivery: true })).status).toBe(409);
      expect((await manual(o.number, { ...body, requestId: undefined })).status).toBe(400);
    });

    it('возврат без отправки вещи: платёжка лежит — деньги уйдут позже; отказала — заявка снова ждёт решения', async () => {
      const o = await paid();
      const s = await shipmentOf(supA.supplierId);
      await prisma.shipment.update({ where: { id: s.id }, data: { status: 'delivered', deliveredAt: new Date() } });
      const ask = async () => {
        await buyer.post(`/api/orders/${o.number}/shipments/1/return`).set('Origin', ORIGIN).send({ items: [{ itemId: s.items[0].id, qty: 1 }], reason: 'Не подошёл размер' }).expect(200);
        return prisma.returnRequest.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
      };
      const approve = (id: string) => supA.agent.post(`/api/supplier/returns/${id}/approve`).set('Origin', ORIGIN).send({ method: 'keep' });
      const first = await ask();
      const spy = vi.spyOn(fake, 'createRefund').mockRejectedValueOnce(refuse());
      expect((await approve(first.id)).status).toBe(502);
      expect(await prisma.returnRequest.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ status: 'requested', decidedAt: null });
      expect((await shipmentOf(supA.supplierId)).items[0].returnedQty).toBe(0);

      spy.mockRejectedValueOnce(down());
      await approve(first.id).expect(200);
      expect(await prisma.returnRequest.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ status: 'refunded' });
      expect(await prisma.payout.count({ where: { kind: 'refund' } })).toBe(0);
      await due();
      expect(await refunds.sweep()).toMatchObject({ done: 1 });
      expect(await prisma.payout.count({ where: { kind: 'refund' } })).toBe(1);
      expect((await shipmentOf(supA.supplierId)).items[0].returnedQty).toBe(1);
      expect(await sentRefunds(o.payment)).toHaveLength(1);
    });

    it('возврат принят, но деньги не ушли: итог приходит вебхуком, отмена откатывает и выплаты', async () => {
      const o = await paid();
      const before = await paidOut(supB.supplierId);
      vi.spyOn(fake, 'createRefund').mockResolvedValue({ id: 'rf-1', status: 'pending' });
      await manual(o.number, await form()).expect(200);
      expect(await prisma.refund.findFirstOrThrow()).toMatchObject({ status: 'pending', providerRefundId: 'rf-1' });
      expect(await paidOut(supB.supplierId)).toBe(0);
      const state = vi.spyOn(fake, 'getRefund').mockResolvedValue({ id: 'rf-1', status: 'canceled', cancelReason: 'insufficient_funds' });
      await webhook('refund.succeeded', { id: 'rf-1', payment_id: o.payment });
      expect(await prisma.refund.findFirstOrThrow()).toMatchObject({ status: 'canceled', lastError: expect.stringContaining('insufficient_funds') });
      expect(await paidOut(supB.supplierId)).toBe(before);
      expect((await shipmentOf(supB.supplierId)).items[0].returnedQty).toBe(0);
      // Повтор уведомления и чужой номер ничего не меняют
      state.mockClear();
      await webhook('refund.succeeded', { id: 'rf-1', payment_id: o.payment });
      await webhook('refund.succeeded', { id: 'rf-чужой', payment_id: o.payment });
      expect(state).not.toHaveBeenCalled();
    });

    it('одновременная отмена покупателем и поставщиком — один возврат на отправление и один возврат товара на склад', async () => {
      const o = await paid();
      const s = await shipmentOf(supA.supplierId);
      await Promise.all([
        buyer.post(`/api/orders/${o.number}/cancel`).set('Origin', ORIGIN),
        supA.agent.post(`/api/supplier/orders/${s.id}/reject`).set('Origin', ORIGIN).send({ reason: 'Нет в наличии' }),
        orders.cancelShipment(s.id, 'cancelled', 'Поставщик не подтвердил'),
      ]);
      expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('cancelled');
      expect((await sentRefunds(o.payment)).reduce((sum, r) => sum + r.amount, 0)).toBe(o.total);
      expect(await prisma.refund.count()).toBe(2);
      expect((await prisma.productVariant.findUniqueOrThrow({ where: { id: va } })).available).toBe(9);
    });
  });

  describe('возвраты: редкие сочетания', () => {
    it('частичный возврат ждал платёжку, а отправление отменили: отказ по нему не лишает покупателя денег', async () => {
      const o = await paid();
      const spy = vi.spyOn(fake, 'createRefund').mockRejectedValue(down());
      await manual(o.number, await form({ withDelivery: true })).expect(200);
      await reject(supB);
      expect((await shipmentOf(supB.supplierId)).status).toBe('rejected');
      // Поставщику за отменённое отправление не положено ничего уже сейчас, а не когда платёжка ответит
      expect(await paidOut(supB.supplierId)).toBe(0);
      spy.mockRejectedValue(refuse());
      await due();
      await refunds.sweep();
      expect(await prisma.refund.findMany()).toEqual([expect.objectContaining({ status: 'pending', generation: 1 })]);
      spy.mockRestore();
      await due();
      await refunds.sweep();
      const s = await shipmentOf(supB.supplierId);
      expect((await sentRefunds(o.payment)).map((r) => r.amount)).toEqual([s.goodsTotal + s.deliveryPrice]);
      expect(await paidOut(supB.supplierId)).toBe(0);
    });

    it('лишний платёж вернули — отмена всё равно возвращает и доставку', async () => {
      const o = await paid();
      const extra = await fake.createPayment({ amount: o.total, description: 'вторая вкладка', idempotenceKey: randomUUID(), returnUrl: '', metadata: { orderId: o.id }, receipt: { customer: { email: '', phone: '' }, items: [] }, transfers: [] } as never);
      await settle(extra.id);
      expect((await sentRefunds(extra.id)).reduce((sum, r) => sum + r.amount, 0)).toBe(o.total);
      await buyer.post(`/api/orders/${o.number}/cancel`).set('Origin', ORIGIN).expect(200);
      expect((await sentRefunds(o.payment)).reduce((sum, r) => sum + r.amount, 0)).toBe(o.total);
    });

    it('поставщик сменил магазин после оплаты — возврат списывается с прежнего', async () => {
      const o = await paid();
      await prisma.supplier.update({ where: { id: supA.supplierId }, data: { yookassaAccountId: 'acc-new' } });
      await reject();
      expect((await sentRefunds(o.payment))[0].sources).toEqual([expect.objectContaining({ accountId: 'acc-a' })]);
    });

    it('после отказа деньги вернули в кабинете платёжки — второй раз они не уходят', async () => {
      const o = await paid();
      const create = vi.spyOn(fake, 'createRefund').mockRejectedValueOnce(refuse());
      await reject();
      const r = await prisma.refund.findFirstOrThrow();
      vi.spyOn(fake, 'listRefunds').mockResolvedValue([{ id: 'rf-кабинет', status: 'succeeded', amount: r.amount, key: null, createdAt: new Date(), accounts: [] }]);
      await admin.post(`/api/admin/orders/${o.number}/refunds/${r.id}/retry`).set('Origin', ORIGIN).expect(200);
      expect(create).toHaveBeenCalledTimes(1);
      expect(await prisma.refund.findFirstOrThrow()).toMatchObject({ status: 'succeeded', providerRefundId: 'rf-кабинет' });
      // Узнали по сумме, а она бывает одинаковой у разных вещей: просим проверить
      expect(mails(app).filter((m) => m.subject.includes('засчитан по кабинету'))).toHaveLength(1);
    });

    it('в кабинете вернули одной суммой за два отправления: повтор останавливается, решает сотрудник', async () => {
      const o = await paid();
      const create = vi.spyOn(fake, 'createRefund').mockRejectedValue(refuse());
      await reject(supA);
      await reject(supB);
      const [a, b] = await prisma.refund.findMany({ orderBy: { createdAt: 'asc' } });
      expect(create).toHaveBeenCalledTimes(2);
      const cabinet = { id: 'rf-общий', status: 'succeeded' as const, amount: a.amount + b.amount, key: null, createdAt: new Date(), accounts: [] };
      const list = vi.spyOn(fake, 'listRefunds').mockResolvedValue([cabinet]);
      create.mockRejectedValue(down());
      await due();
      await refunds.sweep();
      await due();
      await refunds.sweep();
      expect(create).toHaveBeenCalledTimes(2);
      expect(mails(app).filter((m) => m.text.includes('остановлен: в кабинете'))).toHaveLength(2);
      const view = (await admin.get(`/api/admin/orders/${o.number}`)).body.refunds as { held: boolean }[];
      expect(view.map((r) => r.held)).toEqual([true, true]);

      const resolve = (id: string, returned: boolean) => admin.post(`/api/admin/orders/${o.number}/refunds/${id}/resolve`).set('Origin', ORIGIN).send({ returned });
      await resolve(a.id, true).expect(200);
      expect((await resolve(a.id, true)).status).toBe(409);
      expect(await prisma.refund.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: 'succeeded', providerRefundId: null });
      expect(create).toHaveBeenCalledTimes(2);

      // «Отправить»: платёжка молчит, но решение запомнено — следующая попытка идёт без нового вопроса
      await resolve(b.id, false).expect(200);
      expect(create).toHaveBeenCalledTimes(3);
      create.mockRestore();
      await due();
      await refunds.sweep();
      expect(await prisma.refund.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({ status: 'succeeded', lastError: null });
      expect((await sentRefunds(o.payment)).map((r) => r.amount)).toEqual([b.amount]);
      expect(await paidOut(supA.supplierId)).toBe(0);
      expect(await paidOut(supB.supplierId)).toBe(0);
      list.mockRestore();
    });

    it('возврат остановлен, а список платёжки не ответил: без решения сотрудника он не уходит', async () => {
      const o = await paid();
      // Ответа не было — отказа тоже: ключ прежний
      const create = vi.spyOn(fake, 'createRefund').mockRejectedValue(down());
      await manual(o.number, await form()).expect(200);
      const r = await prisma.refund.findFirstOrThrow();
      const list = vi.spyOn(fake, 'listRefunds').mockResolvedValue([{ id: 'rf-x', status: 'succeeded', amount: r.amount + 100, key: null, createdAt: new Date(), accounts: [] }]);
      const next = async () => {
        await due();
        await refunds.sweep();
        return (await prisma.refund.findFirstOrThrow()).lastError;
      };
      expect(await next()).toContain('возврат на другую сумму');
      create.mockClear();
      list.mockRejectedValueOnce(down()).mockRejectedValueOnce(down());
      for (let i = 0; i < 3; i++) expect(await next()).toContain('возврат на другую сумму');
      expect(create).not.toHaveBeenCalled();
    });

    it('чужой возврат на ту же сумму: списанный с другого поставщика не засчитывается', async () => {
      const o = await paid();
      vi.spyOn(fake, 'createRefund').mockRejectedValueOnce(refuse());
      await reject();
      const r = await prisma.refund.findFirstOrThrow();
      vi.spyOn(fake, 'listRefunds').mockResolvedValue([{ id: 'rf-b', status: 'succeeded', amount: r.amount, key: null, createdAt: new Date(), accounts: ['acc-b'] }]);
      await due();
      await refunds.sweep();
      expect(await prisma.refund.findFirstOrThrow()).toMatchObject({ status: 'succeeded', providerRefundId: expect.not.stringMatching('rf-b') });
      expect(await sentRefunds(o.payment)).toHaveLength(1);
    });

    it('ответа не было, и деньги вернули в кабинете — повтор находит этот возврат', async () => {
      await paid();
      const create = vi.spyOn(fake, 'createRefund').mockRejectedValue(down());
      await reject();
      const r = await prisma.refund.findFirstOrThrow();
      vi.spyOn(fake, 'listRefunds').mockRejectedValueOnce(down()).mockResolvedValue([{ id: 'rf-к', status: 'succeeded', amount: r.amount, key: null, createdAt: new Date(), accounts: ['acc-a'] }]);
      // Список не ответил — повтор с прежним ключом безопасен и без него
      await due();
      await refunds.sweep();
      expect(create).toHaveBeenCalledTimes(2);
      await due();
      await refunds.sweep();
      expect(create).toHaveBeenCalledTimes(2);
      expect(await prisma.refund.findFirstOrThrow()).toMatchObject({ status: 'succeeded', providerRefundId: 'rf-к' });
    });

    it('принятый возврат отменили, а у покупателя уже другая заявка: деньги пробуем вернуть дальше, удержание у поставщика одно', async () => {
      const o = await paid();
      const s = await shipmentOf(supA.supplierId);
      const twin = await prisma.shipmentItem.create({ data: { ...s.items[0], id: randomUUID(), size: 'L' } });
      await prisma.shipment.update({ where: { id: s.id }, data: { status: 'delivered', deliveredAt: new Date() } });
      const ask = (itemId: string) => buyer.post(`/api/orders/${o.number}/shipments/1/return`).set('Origin', ORIGIN).send({ items: [{ itemId, qty: 1 }], reason: 'Не подошёл размер' }).expect(200);
      await ask(s.items[0].id);
      const first = await prisma.returnRequest.findFirstOrThrow();
      vi.spyOn(fake, 'createRefund').mockResolvedValueOnce({ id: 'rf-1', status: 'pending' });
      await supA.agent.post(`/api/supplier/returns/${first.id}/approve`).set('Origin', ORIGIN).send({ method: 'keep' }).expect(200);
      await ask(twin.id);
      vi.spyOn(fake, 'getRefund').mockResolvedValueOnce({ id: 'rf-1', status: 'canceled', cancelReason: 'insufficient_funds' });
      await due();
      await refunds.sweep();
      expect(await prisma.returnRequest.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ status: 'refunded' });
      const alert = mails(app).filter((m) => m.subject.includes('не прошёл')).at(-1)!;
      expect(alert.text).toContain('попытка повторится сама');
      await due();
      await refunds.sweep();
      expect(await prisma.refund.findFirstOrThrow()).toMatchObject({ status: 'succeeded', amount: s.items[0].price });
      expect(await prisma.payout.count({ where: { shipmentId: s.id, kind: 'refund' } })).toBe(1);
    });

    it('возврат одной доставки приняли и отменили — пустой строки в выплатах поставщика нет', async () => {
      const o = await paid();
      vi.spyOn(fake, 'createRefund').mockResolvedValueOnce({ id: 'rf-1', status: 'pending' });
      await manual(o.number, { ...(await form()), items: [], withDelivery: true }).expect(200);
      vi.spyOn(fake, 'getRefund').mockResolvedValueOnce({ id: 'rf-1', status: 'canceled', cancelReason: 'insufficient_funds' });
      await due();
      await refunds.sweep();
      expect(await prisma.refund.findFirstOrThrow()).toMatchObject({ status: 'canceled' });
      expect(await prisma.payout.count({ where: { supplierId: supB.supplierId, kind: 'refund' } })).toBe(0);
    });

    it('автоотмена: заказ, который успели подтвердить, не отменяется; возвраты уходят, молчащая платёжка обход не держит', async () => {
      await paid();
      const [a, b] = [await shipmentOf(supA.supplierId), await shipmentOf(supB.supplierId)];
      await prisma.shipment.update({ where: { id: a.id }, data: { status: 'confirmed' } });
      await orders.cancelShipment(a.id, 'cancelled', 'Поставщик не подтвердил заказ', { onlyNew: true });
      expect((await shipmentOf(supA.supplierId)).status).toBe('confirmed');
      await prisma.shipment.update({ where: { id: b.id }, data: { paidAt: new Date(Date.now() - 100 * HOUR) } });
      await orders.sweep();
      expect((await shipmentOf(supB.supplierId)).status).toBe('cancelled');
      expect(await prisma.refund.findMany()).toEqual([expect.objectContaining({ shipmentId: b.id, status: 'succeeded' })]);
    });

    it('поддержка вернула деньги, пока поставщик нажимал «Отклонить», — отказ покупателю не уходит', async () => {
      const o = await paid();
      const s = await shipmentOf(supA.supplierId);
      await prisma.shipment.update({ where: { id: s.id }, data: { status: 'delivered', deliveredAt: new Date() } });
      await buyer.post(`/api/orders/${o.number}/shipments/1/return`).set('Origin', ORIGIN).send({ items: [{ itemId: s.items[0].id, qty: 1 }], reason: 'Не подошёл размер' }).expect(200);
      const { id } = await prisma.returnRequest.findFirstOrThrow();
      const actor = await prisma.user.findFirstOrThrow({ where: { email: 'a@sup.ru' } });
      // Поставщик уже открыл заявку, и тут поддержка вернула деньги: его «Отказать» опоздало
      const returns = app.get(ReturnsService) as unknown as { step: (...a: unknown[]) => Promise<void> };
      const step = returns.step.bind(returns);
      vi.spyOn(returns, 'step').mockImplementationOnce(async (...args) => {
        await admin.post(`/api/admin/orders/${o.number}/shipments/1/refund`).set('Origin', ORIGIN).send({ requestId: randomUUID(), items: [{ itemId: s.items[0].id, qty: 1 }], withDelivery: false, reason: 'По просьбе покупателя' }).expect(200);
        return step(...args);
      });
      await expect(app.get(ReturnsService).reject({ supplierId: supA.supplierId, actor }, id, 'Есть следы носки')).rejects.toMatchObject({ status: 409 });
      expect(await prisma.returnRequest.findFirstOrThrow()).toMatchObject({ status: 'refunded', rejectReason: null });
      expect(mails(app).filter((m) => m.text.includes('следы носки'))).toEqual([]);
    });

    it('возврат по заявке отклонён позже: поставщик узнаёт, а возврат из админки закрывает заявку', async () => {
      const o = await paid();
      const s = await shipmentOf(supA.supplierId);
      await prisma.shipment.update({ where: { id: s.id }, data: { status: 'delivered', deliveredAt: new Date() } });
      await buyer.post(`/api/orders/${o.number}/shipments/1/return`).set('Origin', ORIGIN).send({ items: [{ itemId: s.items[0].id, qty: 1 }], reason: 'Не подошёл размер' }).expect(200);
      const rr = await prisma.returnRequest.findFirstOrThrow();
      const approve = () => supA.agent.post(`/api/supplier/returns/${rr.id}/approve`).set('Origin', ORIGIN).send({ method: 'keep' });
      const spy = vi.spyOn(fake, 'createRefund').mockRejectedValueOnce(down()).mockRejectedValueOnce(refuse());
      await approve().expect(200);
      expect((await buyer.get(`/api/orders/${o.number}`)).body).toMatchObject({ refunded: 0, refundPending: 400000 });
      await due();
      await refunds.sweep();
      expect(await prisma.returnRequest.findFirstOrThrow()).toMatchObject({ status: 'requested' });
      expect(await prisma.notification.count({ where: { title: { contains: 'не прошёл' } } })).toBe(1);

      const body = { requestId: randomUUID(), items: [{ itemId: s.items[0].id, qty: 1 }], withDelivery: false, reason: 'По просьбе покупателя' };
      await admin.post(`/api/admin/orders/${o.number}/shipments/1/refund`).set('Origin', ORIGIN).send(body).expect(200);
      expect((await approve()).status).toBe(409);
      expect(spy).toHaveBeenCalledTimes(3);
      expect(await sentRefunds(o.payment)).toHaveLength(1);
      expect((await buyer.get(`/api/orders/${o.number}`)).body).toMatchObject({ refunded: 400000, refundPending: 0 });
    });

    it('в форме сменили вещь на такую же по цене — это другой возврат, а не повтор', async () => {
      const o = await paid();
      const s = await shipmentOf(supB.supplierId);
      const { id: _id, ...copy } = s.items[0];
      const twin = await prisma.shipmentItem.create({ data: { ...copy, size: 'L' } });
      // Вещь названа явно: база не обещает порядка, и первой могла вернуться её двойник
      const body = await form({ items: [{ itemId: s.items[0].id, qty: 1 }] });
      await manual(o.number, body).expect(200);
      expect((await manual(o.number, { ...body, items: [{ itemId: twin.id, qty: 1 }] })).status).toBe(409);
      await manual(o.number, body).expect(200);
      expect(await prisma.refund.count()).toBe(1);
    });
  });

  describe('оплата', () => {
    it('пока создавался второй платёж, заказ оплатили в другой вкладке — платёж заказа не подменяется', async () => {
      const o = await order();
      await fake.settle(o.payment, 'fail');
      await webhook('payment.canceled', { id: o.payment });
      const pay = () => buyer.post(`/api/orders/${o.number}/pay`).set('Origin', ORIGIN);
      const second = ((await pay().expect(200)).body.confirmationUrl as string).split('/pay/test/')[1];
      await fake.settle(second, 'fail');
      const real = fake.createPayment.bind(fake);
      let third = '';
      vi.spyOn(fake, 'createPayment').mockImplementationOnce(async (x) => {
        const won = await real({ ...x, idempotenceKey: randomUUID() });
        third = won.id;
        await settle(won.id);
        return real(x);
      });
      expect((await pay()).status).toBe(400);
      expect(await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ status: 'paid', paymentId: third });
    });

    it('повтор уведомления об оплате после отмены заказа не возвращает деньги второй раз', async () => {
      const o = await paid();
      await buyer.post(`/api/orders/${o.number}/cancel`).set('Origin', ORIGIN).expect(200);
      expect(await prisma.refund.count()).toBe(2);
      await webhook('payment.succeeded', { id: o.payment });
      await admin.post(`/api/admin/orders/${o.number}/sync-payment`).set('Origin', ORIGIN);
      expect(await prisma.refund.count()).toBe(2);
      expect((await sentRefunds(o.payment)).reduce((sum, r) => sum + r.amount, 0)).toBe(o.total);
    });

    it('поздняя оплата: возврат не теряется при сбое и не дублируется повтором уведомления', async () => {
      const o = await order();
      await prisma.order.update({ where: { id: o.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await orders.sweep();
      const spy = vi.spyOn(fake, 'createRefund').mockRejectedValue(down());
      await settle(o.payment);
      await webhook('payment.succeeded', { id: o.payment });
      spy.mockRestore();
      await webhook('payment.succeeded', { id: o.payment });
      await due();
      await refunds.sweep();
      expect(await prisma.refund.count({ where: { status: 'succeeded' } })).toBe(2);
      expect((await sentRefunds(o.payment)).map((r) => r.sources?.[0]?.accountId).sort()).toEqual(['acc-a', 'acc-b']);
      // Продажи не было — в выплатах пусто
      expect(await prisma.payout.count()).toBe(0);
    });

    it('платёж не на ту сумму заказ не оплачивает, дежурному уходит письмо', async () => {
      const o = await order();
      await prisma.order.update({ where: { id: o.id }, data: { total: o.total + 100 } });
      await settle(o.payment);
      expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('pending_payment');
      expect(mails(app).filter((m) => `${m.subject}${m.text}`.includes('не на ту сумму'))).not.toHaveLength(0);
    });

    it('срок оплаты вышел, а платёжка лежит: заказ не отменяется два часа, оплаченный находится', async () => {
      const o = await order();
      const other = await order();
      const past = (ms: number) => prisma.order.updateMany({ data: { expiresAt: new Date(Date.now() - ms) } });
      await fake.settle(o.payment, 'card');
      await past(60_000);
      const spy = vi.spyOn(fake, 'getPayment').mockRejectedValue(down());
      await orders.sweep();
      expect(await prisma.order.count({ where: { status: 'pending_payment' } })).toBe(2);
      spy.mockRestore();
      await orders.sweep();
      expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('paid');
      expect((await prisma.order.findUniqueOrThrow({ where: { id: other.id } })).status).toBe('cancelled');

      const late = await order();
      await prisma.order.update({ where: { id: late.id }, data: { expiresAt: new Date(Date.now() - 3 * HOUR) } });
      vi.spyOn(fake, 'getPayment').mockRejectedValue(down());
      await orders.sweep();
      expect((await prisma.order.findUniqueOrThrow({ where: { id: late.id } })).status).toBe('cancelled');
    });

    it('почта лежит — заказ оплачен и поставщики знают о нём; уведомления, сорвавшиеся целиком, досылаются', async () => {
      const send = vi.spyOn(app.get(MailService), 'send').mockRejectedValue(new ExternalUnavailable('Письмо не отправлено'));
      const o = await paid();
      send.mockRestore();
      expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('paid');
      expect(await prisma.notification.count({ where: { event: 'order_paid' } })).toBe(2);

      const notify = vi.spyOn(app.get(NotificationsService), 'notify').mockRejectedValue(new Error('база занята'));
      const next = await paid();
      expect((await prisma.order.findUniqueOrThrow({ where: { id: next.id } })).paidNotifiedAt).toBeNull();
      notify.mockRestore();
      await orders.sweep();
      expect(await prisma.notification.count({ where: { event: 'order_paid' } })).toBe(2);
      await orders.sweep(new Date(Date.now() + 3 * 60_000));
      await orders.sweep(new Date(Date.now() + 4 * 60_000));
      expect(await prisma.notification.count({ where: { event: 'order_paid' } })).toBe(4);
      expect(mails(app).filter((m) => m.to === 'buyer@example.ru' && m.text.includes(next.number))).toHaveLength(1);
    });

    it('сверка видит отмену без возврата, зависший возврат и расхождение сумм; лежащая платёжка её останавливает', async () => {
      const o = await paid();
      const rec = async () => (await admin.get('/api/admin/orders/reconcile')).body.mismatches as { number: string; problem: string }[];
      expect(await rec()).toEqual([]);
      const spy = vi.spyOn(fake, 'createRefund').mockRejectedValue(down());
      await reject();
      spy.mockRestore();
      await prisma.refund.updateMany({ data: { createdAt: new Date(Date.now() - 2 * HOUR) } });
      expect(await rec()).toEqual([{ number: o.number, problem: expect.stringMatching(/не завершён: таймаут/) }]);
      await prisma.refund.deleteMany();
      expect(await rec()).toEqual([{ number: o.number, problem: 'отправление 1 отменено без возврата денег' }]);
      // Возврат, сделанный в кабинете платёжки мимо сайта
      await fake.createRefund({ paymentId: o.payment, amount: 100, description: 'вручную', idempotenceKey: 'мимо', receipt: { email: '', phone: '', items: [] }, sources: [] } as never);
      expect((await rec()).map((m) => m.problem)).toContainEqual(expect.stringMatching(/возвращено: в платёжке/));

      for (let i = 0; i < 4; i++) await order();
      const get = vi.spyOn(fake, 'getPayment').mockRejectedValue(down());
      expect((await rec()).map((m) => m.problem)).toContainEqual(expect.stringMatching(/сверка остановлена/));
      expect(get).toHaveBeenCalledTimes(3);
    });
  });

  describe('СДЭК', () => {
    const packed = async () => {
      await paid();
      const s = await shipmentOf(supA.supplierId);
      for (const step of ['confirm', 'pack']) await supA.agent.post(`/api/supplier/orders/${s.id}/${step}`).set('Origin', ORIGIN).expect(200);
      return s.id;
    };
    const waybill = (id: string) => supA.agent.post(`/api/supplier/orders/${id}/waybill`).set('Origin', ORIGIN);
    const load = (id: string) => prisma.shipment.findUniqueOrThrow({ where: { id } });

    it('ответ на создание накладной потерялся: повтор находит заказ, второго не создаёт', async () => {
      const id = await packed();
      const cdek = app.get(DeliveryService).provider;
      const real = cdek.createOrder.bind(cdek);
      const create = vi.spyOn(cdek, 'createOrder').mockImplementationOnce(async (x) => {
        await real(x);
        throw new ExternalUnavailable('СДЭК не отвечает, попробуйте через несколько минут');
      });
      const bad = await waybill(id);
      expect(bad.status).toBe(502);
      expect(bad.body.message).toMatch(/СДЭК не отвечает/);
      expect(await load(id)).toMatchObject({ status: 'packed', cdekUuid: null });
      // СДЭК регистрирует заказ не мгновенно: сразу искать его рано, создавать второй — нельзя
      expect((await waybill(id)).status).toBe(409);
      await prisma.shipment.update({ where: { id }, data: { waybillAskedAt: new Date(Date.now() - 2 * 60_000) } });
      await waybill(id).expect(200);
      expect(create).toHaveBeenCalledTimes(1);
      expect(await load(id)).toMatchObject({ status: 'packed', cdekUuid: expect.any(String) });
    });

    it('двойной клик создаёт один заказ; явный отказ позволяет исправить данные и повторить', async () => {
      const id = await packed();
      const cdek = app.get(DeliveryService).provider;
      const create = vi.spyOn(cdek, 'createOrder').mockRejectedValueOnce(new ExternalRefused('СДЭК: неверный телефон', 400));
      expect((await waybill(id)).body.message).toBe('СДЭК: неверный телефон');
      expect(await load(id)).toMatchObject({ waybillAskedAt: null });
      create.mockClear();
      const both = await Promise.all([waybill(id), waybill(id)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, expect.any(Number)]);
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('СДЭК отклонил заказ при проверке или уже после передачи — отправление снова «упаковано»', async () => {
      const id = await packed();
      const cdek = app.get(DeliveryService).provider;
      const check = vi.spyOn(cdek, 'checkOrder').mockResolvedValueOnce({ state: 'invalid', reason: 'нет такого ПВЗ' });
      expect((await waybill(id)).body.message).toMatch(/нет такого ПВЗ/);
      expect(await load(id)).toMatchObject({ status: 'packed', cdekUuid: null });
      check.mockRejectedValueOnce(new ExternalUnavailable('СДЭК не отвечает'));
      await waybill(id).expect(200);
      expect(await load(id)).toMatchObject({ status: 'packed', cdekUuid: expect.any(String) });
      vi.spyOn(cdek, 'getOrder').mockResolvedValue({ trackNo: null, statusCode: 'INVALID', statusName: 'Некорректный заказ', status: null } as never);
      await app.get(ShippingService).pollAll();
      expect(await load(id)).toMatchObject({ status: 'packed', cdekUuid: null });
      expect(await prisma.notification.count({ where: { title: { contains: 'отклонена в СДЭК' } } })).toBe(1);
    });

    it('СДЭК лежит — опрос статусов останавливается после трёх неудач подряд', async () => {
      await packed();
      const s = await shipmentOf(supA.supplierId);
      await prisma.shipment.updateMany({ data: { status: 'in_transit' } });
      const extra = Array.from({ length: 5 }, (_, i) => i);
      const { id: _id, items: _items, no: _no, ...rest } = s;
      for (const i of extra) await prisma.shipment.create({ data: { ...rest, addressJson: rest.addressJson as object, no: 10 + i, status: 'in_transit', cdekUuid: randomUUID() } });
      const get = vi.spyOn(app.get(DeliveryService).provider, 'getOrder').mockRejectedValue(new ExternalUnavailable('СДЭК не отвечает'));
      await app.get(ShippingService).pollAll();
      expect(get).toHaveBeenCalledTimes(3);
    });
  });

  it('загруженный файл не остаётся на диске: ни после фото, ни после отказа', async () => {
    const { productId } = await prisma.productVariant.findUniqueOrThrow({ where: { id: va } });
    const send = (body: Buffer, contentType: string) => supA.agent.post(`/api/supplier/products/${productId}/media`).set('Origin', ORIGIN).attach('file', body, { filename: 'f', contentType });
    expect((await send(await jpeg(1), 'image/jpeg')).status).toBe(201);
    expect((await send(Buffer.from('не видео'), 'video/mp4')).status).toBe(400);
    expect((await send(Buffer.from('текст'), 'text/plain')).status).toBe(400);
    await vi.waitFor(async () => expect(await readdir(uploadDir)).toEqual([]));
  });

  it('адрес отвергнут почтой — это не «почта лежит»', () => {
    expect(new MailRejected('550 no such user')).not.toBeInstanceOf(ExternalUnavailable);
  });
});
