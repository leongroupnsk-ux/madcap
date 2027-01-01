import type { INestApplication } from '@nestjs/common';
import { returnMoneyUntil, returnUntil } from '@aesculap/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertService } from '../src/common/alert.service';
import { ExternalRefused, ExternalUnavailable } from '../src/common/external';
import { OrdersService } from '../src/orders/orders.service';
import { RefundsService } from '../src/orders/refunds.service';
import { ReturnsService } from '../src/orders/returns.service';
import { ShipmentNewsService } from '../src/orders/shipment-news.service';
import type { FakePaymentsProvider } from '../src/payments/fake.provider';
import { ORIGIN, PASSWORD, bootApp, mails, makeUser, type Agent } from './helpers';
import { DAY, makeShop, type Shop } from './shop';

/** Возврат вещи: заявка → адрес → отправлена → получена → деньги; отказ, спор, молчание поставщика */
describe('возврат вещи', () => {
  let app: INestApplication;
  let shop: Shop;
  let returns: ReturnsService;
  let o: { number: string; id: string; item: { id: string; price: number }; deliveryPrice: number };

  beforeAll(async () => {
    app = await bootApp();
    returns = app.get(ReturnsService);
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    shop = await makeShop(app);
    o = await delivered();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const delivered = async (daysAgo = 1) => {
    const x = await shop.paid();
    await shop.prisma.shipment.update({ where: { id: x.id }, data: { status: 'delivered', deliveredAt: new Date(Date.now() - daysAgo * DAY), handedOverAt: new Date(Date.now() - (daysAgo + 3) * DAY) } });
    return x;
  };
  const post = (who: Agent, path: string, body: object = {}) => who.post(`/api${path}`).set('Origin', ORIGIN).send(body);
  const ask = (body: object = {}) => post(shop.buyer, `/orders/${o.number}/shipments/1/return`, { kind: 'fit', items: [{ itemId: o.item.id, qty: 1 }], reason: 'Не подошёл размер', ...body });
  const last = () => shop.prisma.returnRequest.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
  const asked = async (body: object = {}) => {
    await ask(body).expect(200);
    return (await last()).id;
  };
  const mine = async () => (await shop.buyer.get(`/api/orders/${o.number}`)).body.shipments[0];
  const buyerDoes = (id: string, action: string, body: object = {}) => post(shop.buyer, `/orders/${o.number}/returns/${id}/${action}`, body);
  const supplierDoes = (id: string, action: string, body: object = {}) => post(shop.supA.agent, `/supplier/returns/${id}/${action}`, body);
  const supportDoes = (id: string, action: string, body: object = {}) => post(shop.admin, `/admin/orders/${o.number}/returns/${id}/${action}`, body);
  const ADDRESS = { method: 'cdek', address: 'Тверь, Возвратная 7', note: 'Телефон склада 8 800' };
  const refunds = () => shop.prisma.refund.findMany({ orderBy: { createdAt: 'asc' } });
  const told = async (run: () => PromiseLike<unknown>) => {
    const from = mails(app).length;
    const before = (await shop.notices()).length;
    const alert = vi.spyOn(app.get(AlertService), 'send');
    await run();
    const res = { buyer: shop.mailsTo('buyer@example.ru', from), supplier: shop.mailsTo('a@sup.ru', from), notices: (await shop.notices()).slice(before), support: alert.mock.calls.map((c) => c[0]) };
    alert.mockRestore();
    return res;
  };

  it('вещь не подошла: весь путь по шагам, каждому — своё сообщение, деньги — за вещь без доставки', async () => {
    let t = await told(() => ask().expect(200));
    const { id } = await last();
    expect(t.notices).toEqual([`Заявка на возврат по заказу № ${o.number}-1`]);
    expect(t.supplier).toHaveLength(1);
    expect((await mine()).returns[0]).toMatchObject({ status: 'requested', kind: 'fit', amount: o.item.price, withDelivery: false, canCancel: true, canAppeal: false, moneyUntil: returnMoneyUntil((await last()).createdAt).toISOString() });
    expect((await mine()).returnUntil).toBeNull();
    expect((await shop.supA.agent.get('/api/supplier/orders?status=returns')).body.items[0]).toMatchObject({ returnAction: true });

    t = await told(() => supplierDoes(id, 'approve', ADDRESS).expect(200));
    expect(t.buyer).toHaveLength(1);
    expect(t.buyer[0]!.text).toMatch(/Тверь, Возвратная 7[\s\S]*Дорогу оплачиваете вы[\s\S]*Телефон склада/);
    expect(await refunds()).toEqual([]);
    expect((await mine()).returns[0]).toMatchObject({ status: 'approved', method: 'cdek', address: ADDRESS.address });

    t = await told(() => buyerDoes(id, 'sent', { trackNo: '555' }).expect(200));
    expect(t.supplier[0]!.text).toContain('555');
    expect((await mine()).returns[0]).toMatchObject({ status: 'sent', trackNo: '555', canCancel: false });

    await supplierDoes(id, 'received').expect(200);
    t = await told(() => supplierDoes(id, 'refund').expect(200));
    expect(t.buyer).toHaveLength(1);
    expect(await refunds()).toEqual([expect.objectContaining({ amount: o.item.price, goodsAmount: o.item.price, status: 'succeeded' })]);
    const s = await mine();
    expect(s.returns[0].status).toBe('refunded');
    expect(s.items[0].returnedQty).toBe(1);
    // Вторая вещь осталась — на неё можно подать новую заявку
    expect(s.returnUntil).not.toBeNull();
    expect((await shop.load(o.id)).events.map((e) => e.status).slice(-5)).toEqual(['return_requested', 'return_accepted', 'return_sent', 'return_received', 'return_refunded']);
  });

  it('с каждого шага можно перейти только куда положено, чужие не могут ничего', async () => {
    const set = (id: string, status: string) => shop.prisma.returnRequest.update({ where: { id }, data: { status: status as never, disputedAt: null, approvedAt: null, sentAt: null, receivedAt: null, decidedAt: null } });
    const id = await asked();
    const actions: [string, () => ReturnType<typeof post>, string[]][] = [
      ['поставщик согласен', () => supplierDoes(id, 'approve', ADDRESS), ['requested']],
      ['поставщик отказал', () => supplierDoes(id, 'reject', { reason: 'Есть следы носки' }), ['requested', 'received']],
      ['поставщик получил', () => supplierDoes(id, 'received'), ['approved', 'sent']],
      ['покупатель отправил', () => buyerDoes(id, 'sent'), ['approved']],
      ['покупатель отменил', () => buyerDoes(id, 'cancel'), ['requested', 'approved', 'disputed']],
      ['покупатель оспорил', () => buyerDoes(id, 'appeal', { reason: 'Вещь новая' }), ['rejected']],
      ['поддержка согласовала', () => supportDoes(id, 'approve', ADDRESS), ['requested', 'disputed']],
      ['поддержка отказала', () => supportDoes(id, 'reject', { reason: 'Есть следы носки' }), ['requested', 'approved', 'sent', 'received', 'disputed']],
    ];
    for (const [name, act, allowed] of actions) {
      for (const from of ['requested', 'approved', 'sent', 'received', 'refunded', 'rejected', 'disputed', 'cancelled']) {
        await set(id, from);
        expect((await act()).status, `${name} из ${from}`).toBe(allowed.includes(from) ? 200 : 409);
      }
    }
    expect(await refunds()).toEqual([]);
    // Деньги: поставщик — когда вещь у него или в споре, поддержка — пока заявка открыта
    for (const from of ['requested', 'approved', 'sent', 'refunded', 'rejected', 'cancelled']) {
      await set(id, from);
      expect((await supplierDoes(id, 'refund')).status, from).toBe(409);
    }
    for (const from of ['refunded', 'rejected', 'cancelled']) {
      await set(id, from);
      expect((await supportDoes(id, 'refund')).status, from).toBe(409);
    }
    await set(id, 'requested');
    expect((await post(shop.supB.agent, `/supplier/returns/${id}/approve`, ADDRESS)).status).toBe(404);
    expect((await post(shop.supB.agent, `/supplier/returns/${id}/refund`)).status).toBe(404);
    const other = await makeUser(app, 'other@example.ru');
    for (const a of ['cancel', 'sent', 'appeal']) expect((await post(other, `/orders/${o.number}/returns/${id}/${a}`, { reason: 'чужая заявка' })).status).toBe(404);
    expect((await post(shop.buyer, `/admin/orders/${o.number}/returns/${id}/refund`)).status).toBe(403);
    expect((await supplierDoes(id, 'approve', { method: 'cdek' })).body.errors.address).toMatch(/адрес/);
    expect((await supplierDoes(id, 'reject', { reason: '' })).status).toBe(400);
  });

  it('брак: принимаем и после 7 дней, доставка возвращается, дорогу оплачивает поставщик; «не подошла» — уже нет', async () => {
    o = await delivered(40);
    const { deliveredAt } = await shop.load(o.id);
    expect((await mine()).returnUntil).toEqual({ fit: returnUntil(deliveredAt!, 'fit').toISOString(), defect: returnUntil(deliveredAt!, 'defect').toISOString() });
    const late = await ask();
    expect([late.status, late.body.message]).toEqual([400, expect.stringMatching(/Вернуть вещь, которая не подошла, можно было до/)]);

    const id = await asked({ kind: 'defect', reason: 'Разошёлся шов' });
    expect((await mine()).returns[0]).toMatchObject({ amount: o.item.price + o.deliveryPrice, withDelivery: true });
    const t = await told(() => supplierDoes(id, 'approve', { method: 'post', address: 'Тверь, а/я 7' }).expect(200));
    expect(t.buyer[0]!.text).toMatch(/Почтой России[\s\S]*Дорогу оплачивает поставщик/);
    await supplierDoes(id, 'received').expect(200);
    await supplierDoes(id, 'refund').expect(200);
    expect(await refunds()).toEqual([expect.objectContaining({ amount: o.item.price + o.deliveryPrice, goodsAmount: o.item.price })]);
    // Доставку поставщик не получал — с его выплаты она не удерживается
    const back = await shop.prisma.payout.findFirstOrThrow({ where: { kind: 'refund' } });
    expect(back.amountGoods).toBe(-o.item.price);

    // По второй вещи доставка уже возвращена
    await ask({ kind: 'wrong', reason: 'Прислали другой цвет' }).expect(200);
    expect((await last()).withDelivery).toBe(false);

    o = await delivered(3 * 366);
    expect((await ask({ kind: 'defect' })).body.message).toMatch(/Срок претензий по этому заказу истёк/);
    expect((await mine()).returnUntil).toBeNull();
  });

  it('последний день возврата — целиком', async () => {
    const { deliveredAt } = await shop.load(o.id);
    const until = returnUntil(deliveredAt!, 'fit').getTime();
    vi.useFakeTimers({ toFake: ['Date'], now: until - 1000 });
    try {
      await returns.request(await shop.prisma.user.findFirstOrThrow({ where: { email: 'buyer@example.ru' } }), o.number, 1, { kind: 'fit', items: [{ itemId: o.item.id, qty: 1 }], reason: 'Не подошёл размер' });
      await shop.prisma.returnRequest.deleteMany();
      vi.setSystemTime(until + 1000);
      await expect(returns.request(await shop.prisma.user.findFirstOrThrow({ where: { email: 'buyer@example.ru' } }), o.number, 1, { kind: 'fit', items: [{ itemId: o.item.id, qty: 1 }], reason: 'Не подошёл размер' })).rejects.toMatchObject({ status: 400 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('нет ответа: через сутки напоминание, через три дня решает поддержка, и её решение окончательное', async () => {
    const id = await asked();
    const { createdAt } = await last();
    const at = (ms: number) => new Date(createdAt.getTime() + ms);
    expect(await returns.sweep(at(DAY - 1000))).toEqual({ reminded: 0, toSupport: 0 });
    let t = await told(async () => {
      expect(await returns.sweep(at(DAY + 1000))).toEqual({ reminded: 1, toSupport: 0 });
      expect(await returns.sweep(at(2 * DAY))).toEqual({ reminded: 0, toSupport: 0 });
    });
    expect(t.notices).toEqual([expect.stringMatching(/ждёт ответа по возврату/)]);
    expect(await returns.sweep(at(3 * DAY - 1000))).toEqual({ reminded: 0, toSupport: 0 });
    t = await told(async () => {
      expect(await returns.sweep(at(3 * DAY + 1000))).toEqual({ reminded: 0, toSupport: 1 });
      expect(await returns.sweep(at(3 * DAY + 60_000))).toEqual({ reminded: 0, toSupport: 0 });
    });
    expect([t.buyer.length, t.notices.length, t.support.length]).toEqual([1, 1, 1]);
    expect(await last()).toMatchObject({ status: 'disputed', disputeReason: 'Поставщик не ответил за 3 дня' });
    expect((await shop.admin.get('/api/admin/orders?status=problem')).body).toHaveLength(1);
    expect((await shop.admin.get('/api/admin/dashboard?refresh=1')).body.queues.returns).toBe(1);

    await supportDoes(id, 'reject', { reason: 'На фото следы носки' }).expect(200);
    expect((await mine()).returns[0]).toMatchObject({ status: 'rejected', rejectReason: 'На фото следы носки', canAppeal: false });
    expect((await buyerDoes(id, 'appeal', { reason: 'Не согласна' })).status).toBe(409);
    expect((await shop.admin.get('/api/admin/orders?status=problem')).body).toHaveLength(0);
  });

  it('отказ поставщика покупатель оспаривает; поддержка возвращает деньги, даже если вещь ещё в пути', async () => {
    const id = await asked();
    let t = await told(() => supplierDoes(id, 'reject', { reason: 'Есть следы носки' }).expect(200));
    expect(t.buyer[0]!.text).toMatch(/Есть следы носки[\s\S]*Оспорить отказ/);
    expect((await mine()).returns[0]).toMatchObject({ status: 'rejected', canAppeal: true });
    // Пока открыта другая заявка, спорить о прежней нельзя
    const second = await asked({ kind: 'defect' });
    expect((await mine()).returns.map((r: { canAppeal: boolean }) => r.canAppeal)).toEqual([false, false]);
    expect((await buyerDoes(id, 'appeal', { reason: 'Вещь новая' })).status).toBe(409);
    await buyerDoes(second, 'cancel').expect(200);

    t = await told(() => buyerDoes(id, 'appeal', { reason: 'Вещь новая, бирка на месте' }).expect(200));
    expect([t.buyer.length, t.notices.length, t.support.length]).toEqual([1, 1, 1]);
    // Писать нужно о той заявке, которую решили, а не о последней: у неё другие адрес, сумма и плательщик
    t = await told(() => supportDoes(id, 'approve', ADDRESS).expect(200));
    expect(t.buyer[0]!.text).toMatch(/Тверь, Возвратная 7[\s\S]*Дорогу оплачиваете вы[\s\S]*Комментарий поддержки: Телефон/);
    expect(t.notices).toEqual([`Поддержка согласовала возврат по заказу № ${o.number}-1`]);
    await buyerDoes(id, 'sent').expect(200);
    // Вещь уже в пути: второй раз отправлять нечего
    await shop.prisma.returnRequest.update({ where: { id }, data: { status: 'disputed' } });
    expect((await supportDoes(id, 'approve', ADDRESS)).status).toBe(409);
    t = await told(() => supportDoes(id, 'refund', { withDelivery: true }).expect(200));
    expect(t.notices).toEqual([`Поддержка вернула деньги по заказу № ${o.number}-1`]);
    expect(await refunds()).toEqual([expect.objectContaining({ amount: o.item.price + o.deliveryPrice, status: 'succeeded' })]);
    expect((await supplierDoes(id, 'refund')).status).toBe(409);
  });

  it('вещь отправлена или уже у поставщика, а срок денег подходит — решает поддержка', async () => {
    const id = await asked();
    await supplierDoes(id, 'approve', ADDRESS).expect(200);
    const { createdAt } = await last();
    // Покупатель не отправил вещь — ждём его, поддержку не тревожим
    expect(await returns.sweep(new Date(createdAt.getTime() + 8 * DAY))).toEqual({ reminded: 0, toSupport: 0 });
    await buyerDoes(id, 'sent').expect(200);
    expect(await returns.sweep(new Date(createdAt.getTime() + 7 * DAY - 1000))).toEqual({ reminded: 0, toSupport: 0 });
    expect(await returns.sweep(new Date(createdAt.getTime() + 7 * DAY + 1000))).toEqual({ reminded: 0, toSupport: 1 });
    expect(await last()).toMatchObject({ status: 'disputed' });
    // Отменить заявку покупатель уже не может: вещь в пути
    expect((await buyerDoes(id, 'cancel')).status).toBe(409);
    await supplierDoes(id, 'refund').expect(200);
    expect(await last()).toMatchObject({ status: 'refunded' });
  });

  it('после решения поддержки поставщик снова отказал: это новый отказ, его можно оспорить; отказ поддержки — последний', async () => {
    const id = await asked();
    await supplierDoes(id, 'reject', { reason: 'Нет бирки' }).expect(200);
    await buyerDoes(id, 'appeal', { reason: 'Бирка на месте' }).expect(200);
    await supportDoes(id, 'approve', ADDRESS).expect(200);
    await buyerDoes(id, 'sent').expect(200);
    await supplierDoes(id, 'received').expect(200);
    let t = await told(() => supplierDoes(id, 'reject', { reason: 'Есть следы носки' }).expect(200));
    expect(t.buyer[0]!.text).toMatch(/Оспорить отказ[\s\S]*Вещь вернётся к вам/);
    expect((await mine()).returns[0]).toMatchObject({ status: 'rejected', canAppeal: true, final: false });
    // Вещь у поставщика, её нужно вернуть: контакты покупателя ещё видны
    expect((await shop.supA.agent.get(`/api/supplier/orders/${o.id}`)).body.customer.phone).toBeTruthy();
    t = await told(() => buyerDoes(id, 'appeal', { reason: 'Вещь не носили' }).expect(200));
    expect(t.support).toHaveLength(1);
    t = await told(() => supportDoes(id, 'reject', { reason: 'На фото следы носки' }).expect(200));
    expect(t.buyer[0]!.text).toMatch(/решение поддержки/);
    expect(t.buyer[0]!.text).not.toMatch(/Оспорить отказ/);
    expect(t.notices).toEqual([`Поддержка отказала в возврате по заказу № ${o.number}-1`]);
    expect((await mine()).returns[0]).toMatchObject({ canAppeal: false, final: true });
    await shop.prisma.returnRequest.update({ where: { id }, data: { decidedAt: new Date(Date.now() - 31 * DAY) } });
    expect((await shop.supA.agent.get(`/api/supplier/orders/${o.id}`)).body.customer.phone).toBeNull();
  });

  it('забирает курьер поставщика: в письме нет чужой кнопки, поставщик знает, что ход за ним, не приехал — решает поддержка', async () => {
    const id = await asked();
    const { createdAt } = await last();
    const at = (days: number, ms = 1000) => new Date(createdAt.getTime() + days * DAY + ms);
    let t = await told(() => supplierDoes(id, 'approve', { method: 'pickup' }).expect(200));
    expect(t.buyer[0]!.text).toMatch(/отдадите вещь курьеру/);
    expect(t.buyer[0]!.text).not.toMatch(/Вещь отправлена/);
    expect((await shop.supA.agent.get('/api/supplier/orders/counters')).body.returns).toBe(1);
    expect((await shop.supA.agent.get('/api/supplier/orders?status=action')).body.items).toEqual([expect.objectContaining({ id: o.id, returnAction: true })]);

    expect(await returns.sweep(at(7, -1000))).toEqual({ reminded: 0, toSupport: 0 });
    expect(await returns.sweep(at(7))).toEqual({ reminded: 0, toSupport: 1 });
    expect(await last()).toMatchObject({ status: 'disputed', disputeReason: expect.stringMatching(/Курьер поставщика не забрал/) });
    t = await told(() => supportDoes(id, 'approve', { method: 'pickup' }).expect(200));
    expect(t.supplier[0]!.text).toMatch(/Заберите вещь у покупателя/);
    // Поддержка решила — три дня на следующий шаг, потом заявка снова у неё
    await shop.prisma.returnRequest.update({ where: { id }, data: { createdAt: new Date(Date.now() - 8 * DAY) } });
    expect(await returns.sweep()).toEqual({ reminded: 0, toSupport: 0 });
    expect((await shop.admin.get('/api/admin/orders?status=problem')).body[0].shipments[0].problem).toMatch(/срок денег/);
    expect(await returns.sweep(new Date(Date.now() + 3 * DAY + 1000))).toEqual({ reminded: 0, toSupport: 1 });
    // Вещь доехала, пока решали: поставщик отмечает это и в споре
    await supplierDoes(id, 'received').expect(200);
    expect(await last()).toMatchObject({ status: 'received', receivedAt: expect.any(Date) });
  });

  it('деньги обещали, а платёжка отказала: покупатель узнаёт об этом, заявка — на том же шаге и с прежней суммой', async () => {
    const id = await asked();
    await supplierDoes(id, 'approve', ADDRESS).expect(200);
    const fake = app.get(OrdersService).payments as FakePaymentsProvider;
    const manual = (body: object) => post(shop.admin, `/admin/orders/${o.number}/shipments/1/refund`, { requestId: crypto.randomUUID(), withDelivery: true, reason: 'По просьбе', ...body });
    const create = vi.spyOn(fake, 'createRefund').mockRejectedValue(new ExternalUnavailable('таймаут'));
    let t = await told(() => manual({ items: [{ itemId: o.item.id, qty: 2 }] }).expect(200));
    expect(t.buyer.map((m) => m.text)).toEqual([expect.stringMatching(/Возвращаем/)]);
    create.mockRejectedValue(new ExternalRefused('Платёжный сервис отклонил возврат', 400, 'Недостаточно денег'));
    t = await told(async () => void (await app.get(RefundsService).sweep(new Date(Date.now() + 10 * 60_000))));
    expect(t.buyer.map((m) => m.subject)).toEqual([expect.stringMatching(/задерживается/)]);
    expect((await mine()).returns[0]).toMatchObject({ id, status: 'approved', amount: o.item.price, withDelivery: false });
    expect((await mine()).items[0].returnedQty).toBe(0);

    // Отказ с первой попытки: покупателю ничего не обещали — и писать не о чем, в истории возврата денег нет
    t = await told(async () => void (await manual({ items: [{ itemId: o.item.id, qty: 1 }] }).expect(502)));
    expect(t.buyer).toEqual([]);
    expect((await shop.load(o.id)).events.filter((e) => e.status === 'return_refunded')).toHaveLength(1);
    create.mockRestore();
    await supplierDoes(id, 'received').expect(200);
    t = await told(() => supplierDoes(id, 'refund').expect(200));
    expect(t.buyer).toHaveLength(1);
    expect((await refunds()).at(-1)).toMatchObject({ amount: o.item.price, status: 'succeeded' });
  });

  it('сервер упал сразу после решения о деньгах: письмо покупателю досылается', async () => {
    const id = await asked({ kind: 'defect' });
    const news = app.get(ShipmentNewsService);
    vi.spyOn(news, 'announce').mockResolvedValueOnce(undefined);
    let t = await told(() => supplierDoes(id, 'approve', { method: 'keep' }).expect(200));
    expect(t.buyer).toEqual([]);
    vi.restoreAllMocks();
    t = await told(() => news.sweep(new Date(Date.now() + 3 * 60_000)));
    expect(t.buyer.map((m) => m.text)).toEqual([expect.stringMatching(/Возвращаем/)]);
  });

  it('отправление отменили с возвратом денег: открытая заявка закрывается, второй раз денег по ней не вернуть', async () => {
    const id = await asked();
    await shop.prisma.shipment.update({ where: { id: o.id }, data: { status: 'returning' } });
    await post(shop.admin, `/admin/orders/${o.number}/shipments/1/cancel`, { reason: 'Не вручена' }).expect(200);
    expect(await last()).toMatchObject({ status: 'cancelled' });
    await shop.prisma.returnRequest.update({ where: { id }, data: { status: 'received' } });
    expect((await supplierDoes(id, 'refund')).status).toBe(409);
    expect(await refunds()).toHaveLength(1);
  });

  it('поддержка отказала, пока вещь едет к поставщику: обоим сказано, что вещь вернётся, контакты видны', async () => {
    const id = await asked();
    await supplierDoes(id, 'approve', ADDRESS).expect(200);
    await buyerDoes(id, 'sent', { trackNo: '777' }).expect(200);
    const t = await told(() => supportDoes(id, 'reject', { reason: 'На фото следы носки' }).expect(200));
    expect(t.buyer[0]!.text).toMatch(/дойдёт до поставщика, он отправит её вам обратно/);
    expect(t.supplier[0]!.text).toMatch(/Вещь уже в пути к вам[\s\S]*контакты в заказе/);
    expect((await shop.supA.agent.get(`/api/supplier/orders/${o.id}`)).body.customer.phone).toBeTruthy();
  });

  it('вещь отправили или получили на исходе срока: в тот же день поддержке заявку не передаём', async () => {
    const id = await asked();
    await supplierDoes(id, 'approve', ADDRESS).expect(200);
    await shop.prisma.returnRequest.update({ where: { id }, data: { createdAt: new Date(Date.now() - 8 * DAY), approvedAt: new Date(Date.now() - 6 * DAY) } });
    await buyerDoes(id, 'sent').expect(200);
    expect(await returns.sweep()).toEqual({ reminded: 0, toSupport: 0 });
    await supplierDoes(id, 'received').expect(200);
    expect(await returns.sweep()).toEqual({ reminded: 0, toSupport: 0 });
    expect(await returns.sweep(new Date(Date.now() + DAY + 1000))).toEqual({ reminded: 0, toSupport: 1 });
  });

  it('согласовали после десятого дня: прошедшую дату никому не обещаем', async () => {
    const id = await asked();
    await supplierDoes(id, 'reject', { reason: 'Нет бирки' }).expect(200);
    await shop.prisma.returnRequest.update({ where: { id }, data: { createdAt: new Date(Date.now() - 14 * DAY) } });
    await buyerDoes(id, 'appeal', { reason: 'Бирка на месте' }).expect(200);
    const t = await told(() => supportDoes(id, 'approve', ADDRESS).expect(200));
    expect(t.buyer[0]!.text).toMatch(/Деньги вернём сразу, как поставщик получит вещь/);
    expect(t.supplier[0]!.text).toMatch(/законный срок уже прошёл/);
  });

  const manualRefund = (body: object) => post(shop.admin, `/admin/orders/${o.number}/shipments/1/refund`, { requestId: crypto.randomUUID(), withDelivery: false, items: [], reason: 'По просьбе', ...body });
  const payments = () => app.get(OrdersService).payments as FakePaymentsProvider;
  const NO_MONEY = () => new ExternalRefused('Платёжный сервис отклонил возврат', 400, 'Недостаточно денег');

  it('поддержка вернула деньги без заявки: узнают оба, спорить об этих вещах больше нельзя', async () => {
    const id = await asked({ items: [{ itemId: o.item.id, qty: 2 }] });
    await supplierDoes(id, 'reject', { reason: 'Нет бирки' }).expect(200);
    expect((await mine()).returns[0].canAppeal).toBe(true);
    let t = await told(() => manualRefund({ items: [{ itemId: o.item.id, qty: 1 }] }).expect(200));
    expect(t.buyer.map((m) => m.text)).toEqual([expect.stringMatching(/Возвращаем 4.000/)]);
    expect(t.notices).toEqual([`Поддержка вернула деньги по заказу № ${o.number}-1`]);
    expect((await mine()).returns[0].canAppeal).toBe(false);
    expect((await buyerDoes(id, 'appeal', { reason: 'Бирка на месте' })).status).toBe(409);

    // Одна доставка поставщика не касается. Обещали деньги, а платёжка потом отказала — покупатель узнаёт
    const create = vi.spyOn(payments(), 'createRefund').mockRejectedValue(new ExternalUnavailable('таймаут'));
    t = await told(() => manualRefund({ withDelivery: true }).expect(200));
    expect([t.buyer.length, t.notices.length]).toEqual([1, 0]);
    create.mockRejectedValue(NO_MONEY());
    t = await told(() => app.get(RefundsService).sweep(new Date(Date.now() + 10 * 60_000)));
    expect(t.buyer.map((m) => m.subject)).toEqual([expect.stringMatching(/задерживается/)]);
    expect(await refunds()).toEqual([expect.objectContaining({ status: 'succeeded' }), expect.objectContaining({ status: 'canceled' })]);
  });

  it('ручной возврат закрывает заявку без письма об отказе: покупателю — одно письмо о деньгах, поставщику отказывать уже не в чем', async () => {
    for (const from of ['requested', 'disputed'] as const) {
      const id = await asked({ kind: 'defect', reason: 'Разошёлся шов' });
      if (from === 'disputed') {
        await supplierDoes(id, 'reject', { reason: 'Следы носки' }).expect(200);
        await buyerDoes(id, 'appeal', { reason: 'Не носила' }).expect(200);
      }
      const withDelivery = from === 'requested';
      const t = await told(() => manualRefund({ items: [{ itemId: o.item.id, qty: 1 }], withDelivery }).expect(200));
      const paid = (await refunds()).at(-1)!;
      expect(paid).toMatchObject({ status: 'succeeded', amount: o.item.price + (withDelivery ? o.deliveryPrice : 0) });
      expect(t.buyer.map((m) => m.subject), from).toEqual([expect.stringMatching(/^Возврат по отправлению .* принят/)]);
      expect(t.buyer[0]!.text.replace(/\D/g, '')).toContain(String(Math.floor(paid.amount / 100)));
      expect(t.notices).toEqual([`Поддержка вернула деньги по заказу № ${o.number}-1`]);
      expect((await last())).toMatchObject({ id, status: 'refunded', rejectReason: from === 'disputed' ? 'Следы носки' : null });

      const late = await told(async () => expect((await supplierDoes(id, 'reject', { reason: 'Следы носки' })).status).toBe(409));
      expect(late).toMatchObject({ buyer: [], notices: [] });
      expect(await refunds()).toHaveLength(from === 'requested' ? 1 : 2);
    }
  });

  it('ручной возврат платёжка отклонила: заявка снова открыта, писем нет, отказ виден в журнале заказа', async () => {
    const id = await asked();
    vi.spyOn(payments(), 'createRefund').mockRejectedValueOnce(NO_MONEY());
    const t = await told(() => manualRefund({ items: [{ itemId: o.item.id, qty: 1 }] }).expect(502));
    expect(t.buyer).toEqual([]);
    expect((await last())).toMatchObject({ id, status: 'requested', decidedAt: null });
    const { log } = (await shop.admin.get(`/api/admin/orders/${o.number}`)).body;
    expect(log[0]).toMatchObject({ title: 'Платёжный сервис отклонил возврат', text: expect.stringMatching(/Недостаточно денег/), who: 'admin@example.ru' });
    // Часть заявки отдельно не вернуть: сотруднику подсказываем, где решить её целиком
    await supplierDoes(id, 'reject', { reason: 'Нет бирки' }).expect(200);
    await asked({ items: [{ itemId: o.item.id, qty: 2 }] });
    expect((await manualRefund({ items: [{ itemId: o.item.id, qty: 1 }] })).body.message).toMatch(/решите заявку кнопками в её блоке/);
  });

  it('карточка после решения: видно, кто решил, о чём спорили, что деньги вернули отдельно и что вещь нужно отправить обратно', async () => {
    const card = async () => (await shop.admin.get(`/api/admin/orders/${o.number}`)).body.shipments[0];
    const id = await asked();
    await supplierDoes(id, 'approve', ADDRESS).expect(200);
    await buyerDoes(id, 'sent', { trackNo: 'AB1' }).expect(200);
    await supportDoes(id, 'reject', { reason: 'Есть следы носки' }).expect(200);
    expect((await card()).returns[0]).toMatchObject({ status: 'rejected', final: true, sendBack: true, paidApart: false, rejectReason: 'Есть следы носки' });
    await manualRefund({ items: [{ itemId: o.item.id, qty: 1 }] }).expect(200);
    expect((await card()).returns[0]).toMatchObject({ status: 'rejected', sendBack: false, paidApart: true });
    const second = await asked();
    await supplierDoes(second, 'reject', { reason: 'Нет бирки' }).expect(200);
    await buyerDoes(second, 'appeal', { reason: 'Бирка на месте' }).expect(200);
    await supportDoes(second, 'refund').expect(200);
    expect((await card()).returns[0]).toMatchObject({ status: 'refunded', disputeReason: 'Покупатель не согласен с отказом: Бирка на месте' });
    expect((await card()).supplierContact).toEqual({ name: 'Ирина', phone: expect.stringMatching(/999/), status: 'active' });
  });

  it('поддержка вернула одну доставку: в открытой заявке на брак её больше нет; платёжка отказала — снова есть', async () => {
    const id = await asked({ kind: 'defect' });
    const full = o.item.price + o.deliveryPrice;
    expect((await mine()).returns[0].amount).toBe(full);
    const create = vi.spyOn(payments(), 'createRefund').mockRejectedValueOnce(NO_MONEY());
    await manualRefund({ withDelivery: true }).expect(502);
    expect((await mine()).returns[0]).toMatchObject({ amount: full, withDelivery: true });
    create.mockRestore();
    await manualRefund({ withDelivery: true }).expect(200);
    expect((await mine()).returns[0]).toMatchObject({ id, status: 'requested', amount: o.item.price, withDelivery: false });
  });

  it('платёжка отказала, а покупатель уже подал заявку на другую вещь: деньги по прежней пробуем вернуть дальше', async () => {
    const id = await asked();
    await supplierDoes(id, 'approve', ADDRESS).expect(200);
    await supplierDoes(id, 'received').expect(200);
    const create = vi.spyOn(payments(), 'createRefund').mockRejectedValue(new ExternalUnavailable('таймаут'));
    await supplierDoes(id, 'refund').expect(200);
    await ask().expect(200);
    create.mockRejectedValue(NO_MONEY());
    const t = await told(() => app.get(RefundsService).sweep(new Date(Date.now() + 10 * 60_000)));
    expect(t.support).toHaveLength(1);
    expect(await shop.prisma.returnRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'refunded' });
    expect((await mine()).items[0].returnedQty).toBe(1);
    create.mockRestore();
    await app.get(RefundsService).sweep(new Date(Date.now() + 2 * DAY));
    expect(await refunds()).toEqual([expect.objectContaining({ status: 'succeeded', amount: o.item.price })]);
  });

  it('принятый возврат отменили, вторая заявка тем временем закрылась: в выплатах поставщика удержание одно', async () => {
    const due = () => shop.prisma.refund.updateMany({ where: { status: 'pending' }, data: { nextAttemptAt: new Date(0) } });
    const sum = async () => (await shop.prisma.payout.findMany({ where: { kind: 'refund' } })).map((p) => p.amountGoods);
    const id = await asked();
    await supplierDoes(id, 'approve', ADDRESS).expect(200);
    await supplierDoes(id, 'received').expect(200);
    vi.spyOn(payments(), 'createRefund').mockResolvedValueOnce({ id: 'rf-1', status: 'pending' }).mockRejectedValueOnce(NO_MONEY());
    await supplierDoes(id, 'refund').expect(200);
    const second = await asked();
    vi.spyOn(payments(), 'getRefund').mockResolvedValueOnce({ id: 'rf-1', status: 'canceled', cancelReason: 'insufficient_funds' });
    await due();
    await app.get(RefundsService).sweep();
    await buyerDoes(second, 'cancel').expect(200);
    await due();
    await app.get(RefundsService).sweep();
    expect((await mine()).returns.find((r: { id: string }) => r.id === id).status).toBe('received');
    expect((await sum()).reduce((a, b) => a + b, 0)).toBe(0);
    await supplierDoes(id, 'refund').expect(200);
    expect((await sum()).sort((a, b) => a - b)).toEqual([-o.item.price, -o.item.price, o.item.price]);
  });

  it('доставку вернули по другой заявке: в споре по первой её уже нет', async () => {
    const id = await asked({ kind: 'defect' });
    await supplierDoes(id, 'reject', { reason: 'Следов брака нет' }).expect(200);
    const second = await asked({ kind: 'wrong' });
    await supplierDoes(second, 'approve', { method: 'keep' }).expect(200);
    await buyerDoes(id, 'appeal', { reason: 'Шов разошёлся' }).expect(200);
    expect((await mine()).returns.find((r: { id: string }) => r.id === id)).toMatchObject({ status: 'disputed', amount: o.item.price, withDelivery: false });
    await supportDoes(id, 'refund', { withDelivery: false }).expect(200);
  });

  it('поставщик согласился, а платёжка отказала: «не ответил за 3 дня» не пишем', async () => {
    const id = await asked({ kind: 'defect' });
    vi.spyOn(payments(), 'createRefund').mockRejectedValueOnce(NO_MONEY());
    await supplierDoes(id, 'approve', { method: 'keep' }).expect(502);
    const t = await told(() => returns.sweep(new Date(Date.now() + 3 * DAY + 1000)));
    expect(t.buyer[0]!.text).toMatch(/согласован, но платёжный сервис его отклонил/);
    expect(t.buyer[0]!.text).not.toMatch(/не ответил/);
  });

  it('отказали, а потом вернули деньги из карточки: поставщик не отправляет вещь обратно; платёжка отказала — снова отправляет и знает об этом', async () => {
    const id = await asked({ items: [{ itemId: o.item.id, qty: 2 }] });
    await supplierDoes(id, 'approve', ADDRESS).expect(200);
    await buyerDoes(id, 'sent').expect(200);
    await supplierDoes(id, 'received').expect(200);
    await supplierDoes(id, 'reject', { reason: 'Есть следы носки' }).expect(200);
    const cabinet = async () => (await shop.supA.agent.get(`/api/supplier/orders/${o.id}`)).body;
    expect((await mine()).returns[0]).toMatchObject({ sendBack: true, paidApart: false });
    expect((await cabinet()).customer.phone).toBeTruthy();

    const create = vi.spyOn(payments(), 'createRefund').mockRejectedValue(new ExternalUnavailable('таймаут'));
    let t = await told(() => manualRefund({ items: [{ itemId: o.item.id, qty: 2 }] }).expect(200));
    expect(t.supplier[0]!.text).toMatch(/обратно покупателю не отправляйте/);
    expect((await mine()).returns[0]).toMatchObject({ sendBack: false, paidApart: true });
    expect((await cabinet()).customer.phone).toBeNull();

    create.mockRejectedValue(NO_MONEY());
    t = await told(() => app.get(RefundsService).sweep(new Date(Date.now() + 10 * 60_000)));
    expect(t.notices).toEqual([`Возврат по заказу № ${o.number}-1 не прошёл`]);
    expect(t.supplier[0]!.text).toMatch(/ничего не удержано/);
    expect((await mine()).returns[0]).toMatchObject({ sendBack: true, paidApart: false });
  });

  it('две одинаковые вещи: возврат из карточки относится к отклонённой заявке, возврат по другой заявке — нет', async () => {
    const rejected = async () => {
      const id = await asked();
      await supplierDoes(id, 'approve', ADDRESS).expect(200);
      await supplierDoes(id, 'received').expect(200);
      await supplierDoes(id, 'reject', { reason: 'Есть следы носки' }).expect(200);
      return id;
    };
    const view = async (id: string) => (await mine()).returns.find((r: { id: string }) => r.id === id);
    const first = await rejected();
    // Деньги вернули за вторую вещь: первую поставщик всё ещё должен отправить обратно
    const second = await asked();
    await supplierDoes(second, 'approve', { method: 'keep' }).expect(200);
    expect(await view(first)).toMatchObject({ sendBack: true, paidApart: false, canAppeal: true });

    o = await delivered();
    const id = await rejected();
    const create = vi.spyOn(payments(), 'createRefund').mockRejectedValueOnce(NO_MONEY());
    await manualRefund({ items: [{ itemId: o.item.id, qty: 1 }] }).expect(502);
    expect(await view(id)).toMatchObject({ sendBack: true, paidApart: false, canAppeal: true });
    create.mockRestore();
    const t = await told(() => manualRefund({ items: [{ itemId: o.item.id, qty: 1 }] }).expect(200));
    expect(t.supplier[0]!.text).toMatch(/обратно покупателю не отправляйте/);
    expect(await view(id)).toMatchObject({ sendBack: false, paidApart: true, canAppeal: false });
    expect((await shop.supA.agent.get(`/api/supplier/orders/${o.id}`)).body.customer.phone).toBeNull();
    expect((await buyerDoes(id, 'appeal', { reason: 'Вещь не ношена' })).status).toBe(409);
  });

  it('«отправлять не нужно» — деньги сразу; платёжка отказала — заявка остаётся на прежнем шаге', async () => {
    const id = await asked({ kind: 'defect', reason: 'Пятно' });
    const fake = app.get(OrdersService).payments as FakePaymentsProvider;
    vi.spyOn(fake, 'createRefund').mockRejectedValueOnce(new ExternalRefused('Платёжный сервис отклонил возврат', 400, 'Недостаточно денег'));
    expect((await supplierDoes(id, 'approve', { method: 'keep' })).status).toBe(502);
    expect(await last()).toMatchObject({ status: 'requested', decidedAt: null });
    expect((await mine()).items[0].returnedQty).toBe(0);
    await supplierDoes(id, 'approve', { method: 'keep' }).expect(200);
    expect(await last()).toMatchObject({ status: 'refunded', method: 'keep' });

    // Тот же отказ, когда вещь уже у поставщика: возвращаемся к «получена», а не к началу
    const second = await asked();
    await supplierDoes(second, 'approve', ADDRESS).expect(200);
    await supplierDoes(second, 'received').expect(200);
    vi.spyOn(fake, 'createRefund').mockRejectedValueOnce(new ExternalRefused('Платёжный сервис отклонил возврат', 400, 'Недостаточно денег'));
    expect((await supplierDoes(second, 'refund')).status).toBe(502);
    expect(await last()).toMatchObject({ status: 'received' });
    await supplierDoes(second, 'refund').expect(200);
    expect(await shop.prisma.refund.count({ where: { status: 'succeeded' } })).toBe(2);
  });

  it('двойные нажатия и гонки: одна заявка, один возврат денег', async () => {
    const both = await Promise.all([ask(), ask()]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const { id } = await last();
    await supplierDoes(id, 'approve', ADDRESS).expect(200);
    await supplierDoes(id, 'received').expect(200);
    const pay = await Promise.all([supplierDoes(id, 'refund'), supplierDoes(id, 'refund'), supportDoes(id, 'refund')]);
    expect(pay.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await refunds()).toHaveLength(1);
    // Ручной возврат из карточки заказа закрывает открытую заявку
    await ask().expect(200);
    await post(shop.admin, `/admin/orders/${o.number}/shipments/1/refund`, { requestId: crypto.randomUUID(), items: [{ itemId: o.item.id, qty: 1 }], withDelivery: false, reason: 'По просьбе покупателя' }).expect(200);
    expect(await last()).toMatchObject({ status: 'refunded' });
  });

  it('удалить аккаунт нельзя, пока возврат не закончен или деньги за невручённое не вернулись; в выгрузке данных возвраты есть', async () => {
    const id = await asked();
    const del = () => shop.buyer.post('/api/me/delete').set('Origin', ORIGIN).send({ password: PASSWORD });
    const blocked = await del();
    expect([blocked.status, blocked.body.message]).toEqual([400, expect.stringMatching(/незаконченные возвраты/)]);
    await buyerDoes(id, 'cancel').expect(200);
    await shop.prisma.shipment.updateMany({ data: { status: 'lost' } });
    expect((await del()).status).toBe(400);
    const data = JSON.stringify((await shop.buyer.get('/api/me/export')).body);
    expect(data).toContain('Не подошёл размер');
    await shop.prisma.shipmentItem.updateMany({ data: { returnedQty: 2 } });
    expect((await del()).status).toBeLessThan(300);
  });
});
