import type { INestApplication } from '@nestjs/common';
import { shipReminderAt } from '@aesculap/shared';
import type { SupplierStatus } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertService } from '../src/common/alert.service';
import { ExternalUnavailable } from '../src/common/external';
import { StockService } from '../src/common/stock.service';
import { DeliveryService } from '../src/delivery/delivery.service';
import { RestockService } from '../src/favorites/restock.service';
import { ImportService } from '../src/import/import.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OrdersService } from '../src/orders/orders.service';
import { ReturnsService } from '../src/orders/returns.service';
import { ShippingService } from '../src/orders/shipping.service';
import type { FakePaymentsProvider } from '../src/payments/fake.provider';
import { ORIGIN, agent, bootApp, mails, type Agent, withCode } from './helpers';
import { DAY, HOUR, makeShop, type Shop } from './shop';

const SALES_ENDED = 'Продавец прекратил продажи на площадке';
const REASON = 'Не отвечает на звонки';

/** Поставщик приостановлен — исчез с витрины и доводит заказы до конца; заблокирован — его заказы закрывают без него */
describe('приостановка и блокировка поставщика', () => {
  let app: INestApplication;
  let shop: Shop;
  let orders: OrdersService;
  let A: string;

  beforeAll(async () => {
    app = await bootApp();
    orders = app.get(OrdersService);
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    shop = await makeShop(app);
    A = shop.supA.supplierId;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const setStatus = (status: SupplierStatus, id = A) => shop.prisma.supplier.update({ where: { id }, data: { status, statusReason: status === 'active' ? null : REASON, statusAt: new Date() } });
  const post = (who: Agent, path: string, body: object = {}) => who.post(`/api${path}`).set('Origin', ORIGIN).send(body);
  const anon = () => agent(app);
  const get = async (path: string, who: Agent = anon()) => (await who.get(`/api${path}`)).body;
  const checkout = (both = false) => ({
    lines: [{ variantId: shop.va, qty: 2 }, ...(both ? [{ variantId: shop.vb, qty: 1 }] : [])],
    recipient: { name: 'Елена Смирнова', phone: '+7 (999) 123-45-67', email: 'buyer@example.ru' },
    delivery: { [A]: shop.pvz, ...(both ? { [shop.supB.supplierId]: shop.courier } : {}) },
  });
  const unpaid = async (both = false) => {
    const res = await post(shop.buyer, '/orders', checkout(both));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return { number: res.body.number as string, payment: (res.body.confirmationUrl as string).split('/pay/test/')[1]! };
  };
  const pay = (payment: string) => post(anon(), `/payments/test/${payment}`, { result: 'card' }).expect(200);
  const reserved = async (id = shop.va) => (await shop.prisma.productVariant.findUniqueOrThrow({ where: { id } })).reserved;
  const orderOf = (number: string) => shop.prisma.order.findUniqueOrThrow({ where: { number }, include: { shipments: { orderBy: { no: 'asc' } }, refunds: true } });
  const problems = async () => (await get('/admin/orders?status=problem', shop.admin)).flatMap((o: { shipments: { problem: string | null }[] }) => o.shipments.map((s) => s.problem));
  const product = () => shop.prisma.product.findFirstOrThrow({ where: { supplierId: A } });
  const partnerKey = async () => (await post(shop.supA.agent, '/supplier/api-keys', { name: '1С' })).body.key as string;
  /** Кому что сообщили во время действия */
  const told = async (run: () => Promise<unknown>) => {
    const from = mails(app).length;
    const before = (await shop.notices()).length;
    const alert = vi.spyOn(app.get(AlertService), 'send');
    await run();
    const res = { buyer: shop.mailsTo('buyer@example.ru', from), supplier: shop.mailsTo('a@sup.ru', from), notices: (await shop.notices()).slice(before), support: alert.mock.calls.map(([subject, text, staff]) => ({ subject, text, ...staff })) };
    alert.mockRestore();
    return res;
  };
  const delivered = async () => {
    const o = await shop.paid();
    await shop.prisma.shipment.update({ where: { id: o.id }, data: { status: 'delivered', deliveredAt: new Date(Date.now() - DAY), handedOverAt: new Date(Date.now() - 4 * DAY) } });
    return o;
  };
  const askReturn = async (o: { number: string; item: { id: string } }) => {
    await post(shop.buyer, `/orders/${o.number}/shipments/1/return`, { kind: 'fit', items: [{ itemId: o.item.id, qty: 1 }], reason: 'Не подошёл размер' }).expect(200);
    return shop.prisma.returnRequest.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
  };

  describe('приостановлен', () => {
    it('исчез с витрины, его текущие заказы исполняются; сняли приостановку — товары вернулись', async () => {
      const { slug } = await product();
      const cats = await shop.prisma.category.findFirstOrThrow({ where: { slug: 'kostyumy' } });
      await shop.prisma.brand.create({ data: { name: 'Одинокий', slug: 'odinokiy', products: { create: { supplierId: A, categoryId: cats.id, title: 'Одинокий костюм', slug: 'odin', gender: 'unisex', moderationStatus: 'published', publishedAt: new Date(), variants: { create: { sku: 'ODIN', size: 'M', colorId: (await shop.prisma.color.findFirstOrThrow()).id, price: 100_000, stock: 1 } } } } } });
      const seen = async () => {
        const list = await get('/catalog/products');
        const home = await get('/catalog/home');
        const hint = await get(`/catalog/suggest?q=${encodeURIComponent('Одинокий')}`);
        return {
          list: list.items.some((i: { slug: string }) => i.slug === slug),
          brands: list.facets.brands.some((b: { slug: string }) => b.slug === 'odinokiy'),
          search: (await get(`/catalog/products?q=${encodeURIComponent('Костюм')}`)).items.some((i: { slug: string }) => i.slug === slug),
          hintProducts: hint.products.length > 0,
          hintBrands: hint.brands.length > 0,
          home: home.hits.some((i: { slug: string }) => i.slug === slug),
          page: (await anon().get(`/api/catalog/products/${slug}`)).status === 200,
          reviews: (await anon().get(`/api/catalog/products/${slug}/reviews`)).status === 200,
          cart: (await post(anon(), '/cart/check', { lines: [{ variantId: shop.va, qty: 1 }] })).body.items[0].available,
          sitemap: (await get('/catalog/sitemap')).products.some((p: { slug: string }) => p.slug === slug),
        };
      };
      const all = (v: boolean) => ({ list: v, brands: v, search: v, hintProducts: v, hintBrands: v, home: v, page: v, reviews: v, cart: v, sitemap: v });
      expect(await seen()).toEqual(all(true));

      const key = await partnerKey();
      const first = await shop.paid();
      const second = await shop.paid();
      const waiting = await unpaid();
      await setStatus('paused');
      expect(await seen()).toEqual(all(false));
      const again = await post(shop.buyer, '/orders', checkout());
      expect([again.status, again.body.code]).toEqual([409, 'cart_changed']);

      // Оформленный до приостановки заказ покупатель оплачивает, поставщик о нём узнаёт
      const t = await told(() => pay(waiting.payment));
      expect(t.notices).toEqual([expect.stringMatching(/^Новый заказ/)]);
      expect(t.supplier).toHaveLength(1);
      await orders.sweep();
      expect((await orderOf(waiting.number)).shipments[0]!.status).toBe('new');

      // Кабинет: причина, подтверждение, упаковка, накладная, документ
      expect((await get('/supplier/me', shop.supA.agent)).supplier).toMatchObject({ status: 'paused', statusReason: REASON });
      await shop.step(first.id, 'confirm', 'pack', 'waybill');
      expect((await shop.supA.agent.get(`/api/supplier/orders/${first.id}/documents/waybill`)).status).toBe(200);
      // Учётная система: заказы, подтверждение, остатки
      const api = (path: string) => `/api/partner/v1${path}`;
      const bearer = { Authorization: `Bearer ${key}` };
      expect((await anon().get(api('/orders?status=new')).set(bearer)).body.items).toHaveLength(2);
      expect((await anon().post(api(`/orders/${second.id}/confirm`)).set(bearer)).body).toMatchObject({ status: 'confirmed' });
      expect((await anon().put(api('/stock')).set(bearer).send({ items: [{ sku: 'Костюм-M', stock: 20 }] })).body).toMatchObject({ updated: 1 });
      expect(await seen()).toEqual(all(false));

      // Возврат: отвечает поставщик, поддержке его раньше времени не передают
      await shop.prisma.shipment.update({ where: { id: first.id }, data: { status: 'delivered', deliveredAt: new Date(), handedOverAt: new Date() } });
      const rr = await askReturn(first);
      await app.get(ReturnsService).sweep();
      expect((await shop.prisma.returnRequest.findUniqueOrThrow({ where: { id: rr.id } })).status).toBe('requested');
      await post(shop.supA.agent, `/supplier/returns/${rr.id}/approve`, { method: 'keep' }).expect(200);
      expect((await shop.prisma.returnRequest.findUniqueOrThrow({ where: { id: rr.id } })).status).toBe('refunded');
      expect(await problems()).toEqual([]);

      await setStatus('active');
      expect(await seen()).toEqual(all(true));
    });

    it('отмена заказа не обещает, что вещи снова в продаже', async () => {
      const o = await shop.paid();
      await setStatus('paused');
      await post(shop.buyer, `/orders/${o.number}/cancel`).expect(200);
      const last = await shop.prisma.notification.findFirstOrThrow({ where: { supplierId: A }, orderBy: { createdAt: 'desc' } });
      expect(last.body).toMatch(/Вещи вернулись в остаток\.$/);
    });

    it('о новых акциях не сообщаем, отмеченные редактором товары видны ему как снятые', async () => {
      await setStatus('paused');
      const { id } = await product();
      const day = (n: number) => new Date(Date.now() + n * DAY).toISOString();
      const from = (await shop.notices()).length;
      await post(shop.admin, '/admin/promotions', { name: 'Весна', badge: 'Весна', minDiscountPct: 10, commissionPct: 5, applyFrom: day(-1), applyTo: day(5), startsAt: day(6), endsAt: day(10), onHomepage: false }).expect(201);
      expect((await shop.notices()).slice(from)).toEqual([]);
      expect(await shop.notices(shop.supB.supplierId)).toContain('Новая акция: Весна');

      const { settings } = await get('/admin/storefront', shop.admin);
      const save = async () => (await shop.admin.put('/api/admin/storefront').set('Origin', ORIGIN).send({ ...settings, hitsProductIds: [id] }).expect(200)).body.hits[0].visible;
      expect(await save()).toBe(false);
      await setStatus('active');
      expect(await save()).toBe(true);
    });

    it('«Сообщить о поступлении»: подписка принимается и с остатком, письмо — одно, когда продажи возобновились', async () => {
      const subscribe = () => post(anon(), '/restock', { variantId: shop.va, email: 'guest@example.ru', consent: true });
      const restock = app.get(RestockService);
      const letters = () => mails(app).filter((m) => m.to === 'guest@example.ru' && /снова в наличии/i.test(m.subject)).length;
      expect((await subscribe()).body.message).toMatch(/есть в наличии/);
      await setStatus('paused');
      await subscribe().expect(200);
      await restock.run({});
      expect(letters()).toBe(0);
      await setStatus('active');
      await restock.run({});
      await restock.run({});
      expect(letters()).toBe(1);

      await setStatus('blocked');
      expect((await subscribe()).status).toBe(404);
    });
  });

  describe('остановка во время оформления', () => {
    it('статус сменился, пока считалась доставка: 409, ни заказа, ни резерва', async () => {
      const delivery = app.get(DeliveryService);
      const quote = delivery.quote.bind(delivery);
      vi.spyOn(delivery, 'quote').mockImplementation(async (...args) => {
        await setStatus('paused');
        return quote(...args);
      });
      const res = await post(shop.buyer, '/orders', checkout(true));
      expect([res.status, res.body.code]).toEqual([409, 'cart_changed']);
      expect(res.body.message).toBe('Изменилось наличие: Костюм. Обновите корзину.');
      expect(await shop.prisma.order.count()).toBe(0);
      expect([await reserved(), await reserved(shop.vb)]).toEqual([0, 0]);
    });

    it('смена статуса ещё не записана: заказ ждёт её и отклоняется', async () => {
      const waiting = () => shop.prisma.$queryRaw<unknown[]>`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR SHARE%'`;
      let order!: Promise<{ status: number; body: { code?: string } }>;
      let waited = false;
      await shop.prisma.$transaction(
        async (tx) => {
          await tx.supplier.update({ where: { id: A }, data: { status: 'blocked' } });
          order = post(shop.buyer, '/orders', checkout()).then((r) => r);
          for (let i = 0; i < 100 && !waited; i++) {
            await new Promise((r) => setTimeout(r, 50));
            waited = (await waiting()).length > 0;
          }
        },
        { timeout: 20_000 },
      );
      const res = await order;
      expect(waited).toBe(true);
      expect([res.status, res.body.code]).toEqual([409, 'cart_changed']);
      expect(await reserved()).toBe(0);
    });

    it('заказ записывается раньше: остановка ждёт его и видит как текущий', async () => {
      const stock = app.get(StockService);
      const reserve = stock.reserve.bind(stock);
      let stopped = false;
      let stop!: Promise<unknown>;
      vi.spyOn(stock, 'reserve').mockImplementationOnce(async (tx, items) => {
        stop = setStatus('blocked').then(() => (stopped = true));
        await new Promise((r) => setTimeout(r, 300));
        expect(stopped).toBe(false);
        return reserve(tx, items);
      });
      const { number } = await unpaid();
      await stop;
      await orders.sweep();
      expect(await orderOf(number)).toMatchObject({ status: 'cancelled', cancelReason: SALES_ENDED });
    });
  });

  describe('заблокирован: заказы', () => {
    it('неоплаченный отменяется сразу и целиком, вещи снова продаются; поздняя оплата возвращается', async () => {
      const o = await unpaid(true);
      await setStatus('blocked', shop.supB.supplierId);
      await setStatus('paused');
      expect(await orders.sweep()).toMatchObject({ expired: 1, autoCancelled: 0 });
      const now = await orderOf(o.number);
      expect(now).toMatchObject({ status: 'cancelled', cancelReason: SALES_ENDED });
      expect(now.shipments.map((s) => s.status)).toEqual(['cancelled', 'cancelled']);
      expect([await reserved(), await reserved(shop.vb)]).toEqual([0, 0]);
      expect((await post(shop.buyer, `/orders/${o.number}/pay`)).body.message).toBe('Заказ уже оплачен или отменён');

      await pay(o.payment);
      const back = (await orderOf(o.number)).refunds;
      expect(back.reduce((sum, r) => sum + r.amount, 0)).toBe(now.total);
      expect(back.every((r) => r.status === 'succeeded')).toBe(true);
    });

    it('неоплаченный приостановленного не трогаем, просроченный отменяем с прежней причиной', async () => {
      const o = await unpaid();
      await setStatus('paused');
      expect(await orders.sweep()).toMatchObject({ expired: 0 });
      await shop.prisma.order.update({ where: { number: o.number }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await orders.sweep();
      expect(await orderOf(o.number)).toMatchObject({ status: 'cancelled', cancelReason: 'Не оплачен вовремя' });
    });

    it('оплата прошла, а уведомление потерялось: сначала «оплачен», потом отмена с возвратом денег', async () => {
      const o = await unpaid();
      await (orders.payments as FakePaymentsProvider).settle(o.payment, 'card');
      await setStatus('blocked');
      await orders.sweep();
      const now = await orderOf(o.number);
      expect(now).toMatchObject({ status: 'cancelled', paidAt: expect.any(Date), cancelReason: SALES_ENDED });
      expect(now.refunds).toMatchObject([{ status: 'succeeded', amount: now.total }]);
    });

    it('платёжка не отвечает: заказ не отменяем, пока не узнаем, оплачен ли он', async () => {
      const o = await unpaid();
      await setStatus('blocked');
      const silent = vi.spyOn(orders.payments, 'getPayment').mockRejectedValue(new ExternalUnavailable('ЮKassa не отвечает'));
      await orders.sweep();
      expect((await orderOf(o.number)).status).toBe('pending_payment');
      silent.mockRestore();
      await orders.sweep();
      expect((await orderOf(o.number)).status).toBe('cancelled');
    });

    it('оплаченный новый: отменяется только его отправление, деньги и письмо — покупателю, поставщику — ничего', async () => {
      const o = await shop.paid({ both: true });
      await setStatus('blocked');
      const t = await told(() => orders.sweep());
      const now = await orderOf(o.number);
      expect(now.status).toBe('paid');
      expect(now.shipments.map((s) => s.status)).toEqual(['cancelled', 'new']);
      const [a] = now.shipments;
      expect(now.refunds).toMatchObject([{ shipmentId: a!.id, status: 'succeeded', amount: a!.goodsTotal + a!.deliveryPrice, reason: SALES_ENDED }]);
      expect(t.buyer).toHaveLength(1);
      expect(t.buyer[0]!.text).toContain(SALES_ENDED);
      expect([t.notices, t.supplier]).toEqual([[], []]);
      expect(await reserved()).toBe(0);

      const again = await told(() => orders.sweep());
      expect([again.buyer, (await orderOf(o.number)).refunds.length]).toEqual([[], 1]);
    });

    it('подтверждённый и упакованный ждут поддержку в «Проблемных», счётчик на главной тот же; доступ вернули — отгружает сам', async () => {
      const a = await shop.paid();
      await shop.step(a.id, 'confirm');
      const b = await shop.paid();
      await shop.step(b.id, 'confirm', 'pack', 'waybill');
      const moving = await shop.paid();
      await shop.prisma.shipment.update({ where: { id: moving.id }, data: { status: 'in_transit', handedOverAt: new Date() } });
      expect(await problems()).toEqual([]);

      await setStatus('blocked');
      await orders.sweep();
      expect([(await shop.load(a.id)).status, (await shop.load(b.id)).status, (await shop.load(moving.id)).status]).toEqual(['confirmed', 'packed', 'in_transit']);
      const text = 'Поставщик заблокирован: отмените отправление или верните поставщику доступ';
      expect(await problems()).toEqual([text, text]);
      const { queues } = await get('/admin/dashboard', shop.admin);
      expect(queues.problemOrders).toBe(2);

      await post(shop.admin, `/admin/orders/${a.number}/shipments/1/cancel`, { reason: 'Поставщик заблокирован' }).expect(200);
      expect(await problems()).toEqual([text]);
      await setStatus('active');
      expect(await problems()).toEqual([]);
      await shop.supA.agent.get(`/api/supplier/orders/${b.id}`).expect(200);
    });
  });

  describe('заблокирован: возвраты и сообщения', () => {
    it('новая заявка уходит поддержке сразу, покупатель получает письмо; начатый возврат — в «Проблемных»', async () => {
      const o = await delivered();
      await setStatus('blocked');
      const rr = await askReturn(o);
      const t = await told(() => app.get(ReturnsService).sweep());
      expect(await shop.prisma.returnRequest.findUniqueOrThrow({ where: { id: rr.id } })).toMatchObject({ status: 'disputed', disputeReason: 'Кабинет поставщика закрыт' });
      expect(t.buyer).toHaveLength(1);
      expect(t.buyer[0]!.text).toContain('Кабинет поставщика закрыт');
      expect(t.support.map((x) => x.subject)).toEqual([`Возврат по заказу ${o.number}-1 ждёт вашего решения`]);
      expect([t.notices, t.supplier]).toEqual([[], []]);
      expect(await problems()).toEqual(['Возврат ждёт решения поддержки']);

      // Поддержка согласовала, покупатель отправил: дальше ход поставщика, а его нет
      await post(shop.admin, `/admin/orders/${o.number}/returns/${rr.id}/approve`, { method: 'cdek', address: 'Тверь, Возвратная 7', note: '' }).expect(200);
      expect(await problems()).toEqual([]);
      await post(shop.buyer, `/orders/${o.number}/returns/${rr.id}/sent`, { trackNo: '555' }).expect(200);
      expect(await problems()).toEqual(['Поставщик заблокирован: закончите возврат за него или верните поставщику доступ']);
      expect((await get('/admin/dashboard', shop.admin)).queues.problemOrders).toBe(1);
      await post(shop.admin, `/admin/orders/${o.number}/returns/${rr.id}/refund`).expect(200);
      expect(await problems()).toEqual([]);
    });

    it('отказали в возврате, а вещь уже у него: вернуть её просим поддержку, покупателю не обещаем звонок поставщика', async () => {
      const o = await delivered();
      const rr = await askReturn(o);
      await post(shop.supA.agent, `/supplier/returns/${rr.id}/approve`, { method: 'cdek', address: 'Тверь, Возвратная 7', note: '' }).expect(200);
      await post(shop.buyer, `/orders/${o.number}/returns/${rr.id}/sent`, { trackNo: '555' }).expect(200);
      await setStatus('blocked');
      const t = await told(() => post(shop.admin, `/admin/orders/${o.number}/returns/${rr.id}/reject`, { reason: 'Вещь носили' }).expect(200));
      expect(t.support).toEqual([{ subject: `Верните вещь покупателю: заказ ${o.number}-1`, text: expect.stringContaining('он заблокирован и об отказе не узнает'), event: 'order_problem', link: `/admin/orders/${o.number}` }]);
      expect([t.notices, t.supplier]).toEqual([[], []]);
      expect(t.buyer).toHaveLength(1);
      expect(t.buyer[0]!.text).toContain('поддержка договорится об отправке');
      expect(t.buyer[0]!.text).not.toMatch(/поставщик[^.]*(свяжется|отправит)/);
      // В заказе — то же, что в письме
      const card = (await shop.buyer.get(`/api/orders/${o.number}`).expect(200)).body;
      expect(card.shipments[0].returns[0]).toMatchObject({ sendBack: true, sendBackBySupport: true });
      await setStatus('active');
      expect((await shop.buyer.get(`/api/orders/${o.number}`)).body.shipments[0].returns[0]).toMatchObject({ sendBack: true, sendBackBySupport: false });
    });

    it('отказали ещё до блокировки: поддержка узнаёт о вещах, которые поставщик должен вернуть, при самой блокировке', async () => {
      const refused = async (sent: boolean, decidedAt = new Date()) => {
        const o = await delivered();
        const rr = await askReturn(o);
        await post(shop.supA.agent, `/supplier/returns/${rr.id}/approve`, { method: 'cdek', address: 'Тверь, Возвратная 7', note: '' }).expect(200);
        if (sent) await post(shop.buyer, `/orders/${o.number}/returns/${rr.id}/sent`, { trackNo: '555' }).expect(200);
        await post(shop.admin, `/admin/orders/${o.number}/returns/${rr.id}/reject`, { reason: 'Вещь носили' }).expect(200);
        await shop.prisma.returnRequest.update({ where: { id: rr.id }, data: { decidedAt } });
        return o;
      };
      const block = (from = 'active') => post(shop.admin, `/admin/suppliers/${A}/status`, { from, to: 'blocked', reason: REASON }).expect(200);
      // Вещь осталась у покупателя; отказали давно — отправлять нечего
      await refused(false);
      await refused(true, new Date(Date.now() - 31 * DAY));
      expect((await told(() => block())).support).toEqual([]);
      await setStatus('active');

      const a = await refused(true);
      expect((await get(`/admin/suppliers/${A}/impact`, shop.admin)).toSendBack).toBe(1);
      let t = await told(() => block());
      expect(t.support).toEqual([{ subject: `Верните вещь покупателю, поставщик заблокирован: заказ ${a.number}-1`, text: expect.stringMatching(/ООО a@sup\.ru, \+79991234567\.\n\d+-1: вещь едет к поставщику$/), event: 'order_problem', link: `/admin/orders/${a.number}` }]);
      expect((await shop.buyer.get(`/api/orders/${a.number}`)).body.shipments[0].returns[0]).toMatchObject({ sendBack: true, sendBackBySupport: true });

      await setStatus('active');
      const b = await refused(true);
      t = await told(() => block());
      expect(t.support).toHaveLength(1);
      expect(t.support[0]).toMatchObject({ subject: `Верните вещь покупателю, поставщик заблокирован: заказ ${a.number}-1 и ещё 1`, link: `/admin/orders?supplier=${A}` });
      for (const o of [a, b]) expect(t.support[0]!.text).toContain(`/admin/orders/${o.number}`);
    });

    it('накладную удалили в СДЭК: приостановленному — уведомление, вместо заблокированного узнаёт поддержка', async () => {
      const shipping = app.get(ShippingService);
      const packed = async () => {
        const o = await shop.paid();
        await shop.step(o.id, 'confirm', 'pack', 'waybill');
        return o;
      };
      const [a, b] = [await packed(), await packed()];
      vi.spyOn(app.get(DeliveryService).provider, 'getOrder').mockResolvedValue({ trackNo: null, statusCode: 'INVALID', statusName: 'Некорректный заказ', status: null, unknown: false, reason: null });
      await setStatus('paused');
      let t = await told(() => shipping.sync(a.id));
      expect([t.notices, t.support]).toEqual([[`Накладная по заказу № ${a.number}-1 отклонена в СДЭК`], []]);
      await setStatus('blocked');
      t = await told(() => shipping.sync(b.id));
      expect([t.notices, t.supplier]).toEqual([[], []]);
      expect(t.support).toEqual([{ subject: `Накладная отклонена в СДЭК, а поставщик заблокирован: заказ ${b.number}-1`, text: expect.stringMatching(/Отмените отправление[\s\S]*ООО a@sup\.ru \(заблокирован\), \+79991234567/), event: 'order_problem', link: `/admin/orders/${b.number}` }]);
      expect((await shop.load(b.id)).cdekUuid).toBeNull();
    });

    it('утро последнего дня отгрузки: одно письмо поддержке о всех заказах заблокированного, второй раз не приходит', async () => {
      const shipping = app.get(ShippingService);
      const [a, b] = [await shop.paid(), await shop.paid()];
      for (const o of [a, b]) await shop.step(o.id, 'confirm');
      const at = shipReminderAt((await shop.load(a.id)).shipBy!);
      await setStatus('blocked');
      const t = await told(() => shipping.sweep(at));
      expect([t.notices, t.supplier]).toEqual([[], []]);
      expect(t.support).toHaveLength(1);
      expect(t.support[0]!.subject).toMatch(/^Сегодня последний день отгрузки, а поставщик заблокирован: заказ \d+-1 и ещё 1$/);
      for (const o of [a, b]) expect(t.support[0]!.text).toContain(`/admin/orders/${o.number}`);
      expect((await told(() => shipping.sweep(new Date(at.getTime() + 60_000)))).support).toEqual([]);
    });

    it('уведомления: заблокированному поставщику и заблокированному сотруднику не приходит ничего, приостановленному — всё', async () => {
      const notify = () => told(() => app.get(NotificationsService).notify(A, 'return', { title: 'Проверка' }));
      await setStatus('paused');
      let t = await notify();
      expect([t.notices, t.supplier.length]).toEqual([['Проверка'], 1]);
      await setStatus('blocked');
      t = await notify();
      expect([t.notices, t.supplier]).toEqual([[], []]);
      await setStatus('active');
      await shop.prisma.user.update({ where: { email: 'a@sup.ru' }, data: { blockedAt: new Date() } });
      t = await notify();
      expect([t.notices, t.supplier]).toEqual([[], []]);
    });
  });

  describe('доступ и загрузки', () => {
    it('кабинет и API заблокированного закрыты: код и причина — только его сотрудникам', async () => {
      const key = await partnerKey();
      await setStatus('blocked');
      const me = await shop.supA.agent.get('/api/supplier/me');
      expect(me.status).toBe(403);
      expect(me.body).toMatchObject({ code: 'supplier_blocked', reason: REASON, message: expect.stringContaining('заблокирован') });
      const api = await anon().get('/api/partner/v1/orders').set({ Authorization: `Bearer ${key}` });
      expect([api.status, api.body.message]).toEqual([403, 'Кабинет поставщика заблокирован. Напишите в поддержку.']);
      for (const who of [shop.buyer, shop.supB.agent]) {
        const res = await who.get('/api/supplier/me').set('X-Supplier-Id', A);
        expect(res.status).toBe(403);
        expect(res.body.code).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toContain(REASON);
      }
      await setStatus('pending');
      expect((await anon().get('/api/partner/v1/orders').set({ Authorization: `Bearer ${key}` })).body.message).toMatch(/ещё не активирован/);
    });

    it('сотрудник двух поставщиков: первого заблокировали — открывается второй', async () => {
      const { id: userId } = await shop.prisma.user.findUniqueOrThrow({ where: { email: 'a@sup.ru' } });
      await shop.prisma.supplierMember.create({ data: { supplierId: shop.supB.supplierId, userId, role: 'warehouse' } });
      const mine = () => shop.supA.agent.get('/api/supplier/me');
      expect((await mine()).body.supplier.id).toBe(A);
      await setStatus('blocked');
      expect((await mine()).body).toMatchObject({ role: 'warehouse', supplier: { id: shop.supB.supplierId } });
      expect((await mine().set('X-Supplier-Id', A)).body).toMatchObject({ code: 'supplier_blocked', reason: REASON });
      await setStatus('blocked', shop.supB.supplierId);
      expect((await mine()).body.code).toBe('supplier_blocked');
    });

    it('фиды: работающего и приостановленного читаем, заблокированного — нет; доступ вернули — со следующего прохода', async () => {
      const imports = app.get(ImportService);
      const B = shop.supB.supplierId;
      await shop.prisma.supplier.updateMany({ data: { ymlFeedUrl: 'http://127.0.0.1:1/feed.xml' } });
      const run = vi.spyOn(imports, 'syncFeed').mockResolvedValue({} as never);
      await setStatus('paused');
      expect((await imports.syncDueFeeds()).sort()).toEqual([A, B].sort());
      await setStatus('blocked');
      expect(await imports.syncDueFeeds()).toEqual([B]);
      await shop.prisma.supplierFeedSchedule.createMany({ data: [A, B].map((supplierId) => ({ supplierId, lastRunAt: new Date(Date.now() - (supplierId === A ? 50 : 0) * HOUR) })) });
      expect(await imports.syncDueFeeds()).toEqual([]);
      await setStatus('active');
      expect(await imports.syncDueFeeds()).toEqual([A]);
      expect(run).toHaveBeenCalledTimes(4);
    });

    it('повторная заявка с тем же ИНН: модератор видит, что поставщик заблокирован', async () => {
      await setStatus('blocked');
      const apply = await post(anon(), '/supplier-applications', { company: 'ООО Снова', inn: '7707083893', contactName: 'Ирина', phone: '+7 999 123-45-67', email: 'again@sup.ru', assortment: 'скрабы', acceptPdn: true }).expect(201);
      const approve = () => post(shop.admin, `/admin/applications/${apply.body.id}/approve`);
      expect((await approve()).body.message).toBe('Поставщик с ИНН 7707083893 уже подключён (заблокирован)');
      await setStatus('active');
      expect((await approve()).body.message).toBe('Поставщик с ИНН 7707083893 уже подключён');
    });
  });

  describe('выплаты', () => {
    const registry = async () => (await shop.admin.get('/api/admin/payouts/registry').expect(200)).body;
    const pendingOf = async (id = A) => (await registry()).pending.suppliers.find((x: { supplierId: string }) => x.supplierId === id);
    const create = () => post(shop.admin, '/admin/payouts/registry');
    const details = { legalName: 'ООО Тест', inn: '7707083893', account: '40702810900000012345', bik: '044525225' };
    /** Доставленный заказ аварийного режима: строки к выплате у обоих поставщиков */
    const sold = async () => {
      await shop.admin.put('/api/admin/payouts/registry/mode').set('Origin', ORIGIN).send({ mode: 'registry', reason: 'Сплит недоступен' });
      const o = await shop.paid({ both: true });
      await shop.prisma.shipment.updateMany({ where: { orderId: o.orderId }, data: { status: 'delivered', deliveredAt: new Date() } });
      await shop.prisma.supplier.updateMany({ data: { payoutLegalName: details.legalName, payoutInn: details.inn, payoutBik: details.bik, payoutAccount: details.account } });
      return o;
    };

    /** Первые реквизиты поставщика: прежнего счёта нет */
    const first = async () => {
      await shop.prisma.supplier.update({ where: { id: A }, data: { payoutStatus: 'not_connected', payoutLegalName: null, payoutInn: null, payoutBik: null, payoutAccount: null } });
      const res = await shop.supA.agent.put('/api/supplier/payouts/details').set('Origin', ORIGIN).send({ ...details, ...(await withCode(app, 'a@sup.ru'))() }).expect(200);
      return res.body.request.id as string;
    };

    it('список поставщиков — в любом статусе; новые реквизиты приостановленного можно подключить', async () => {
      await setStatus('blocked', shop.supB.supplierId);
      await setStatus('paused');
      const request = await first();
      const rows = (await get('/admin/payouts', shop.admin)) as { id: string; status: string; payoutStatus: string }[];
      expect(rows.map((r) => [r.id, r.status, r.payoutStatus])).toEqual([[A, 'paused', 'in_review'], [shop.supB.supplierId, 'blocked', 'active']]);
      await post(shop.admin, `/admin/payouts/requests/${request}/approve`, { accountId: 'acc-new' }).expect(200);
      expect((await shop.prisma.supplier.findUniqueOrThrow({ where: { id: A } })).status).toBe('paused');
    });

    it('реестр: заблокированному и с непроверенными реквизитами не платим, остальным — платим; потом строки не теряются', async () => {
      await sold();
      const sum = 2 * 400_000 * 0.9;
      await setStatus('blocked');
      expect(await pendingOf()).toMatchObject({ amount: sum, problem: 'Поставщик заблокирован — выплата удержана. Чтобы выплатить, переведите его в «Приостановлен»' });
      expect((await create().expect(201)).body.registries[0]).toMatchObject({ total: 300_000 * 0.9, rows: 1, problem: null });

      await setStatus('paused');
      const request = await first();
      expect(await pendingOf()).toMatchObject({ amount: sum, problem: 'Реквизиты на проверке', note: null });
      expect((await create()).body.message).toBe('Нечего включать в реестр');
      await post(shop.admin, `/admin/payouts/requests/${request}/approve`, { accountId: 'acc-new' }).expect(200);
      expect((await create().expect(201)).body.registries[0]).toMatchObject({ total: sum, rows: 1 });
    });

    it('реестр собран, а поставщика заблокировали: файл для банка не отдаём, после отмены строки ждут; оплаченный реестр не меняется', async () => {
      await sold();
      const [reg] = (await create().expect(201)).body.registries;
      const csv = () => shop.admin.get(`/api/admin/payouts/registry/${reg.id}/csv`);
      await csv().expect(200);
      await setStatus('blocked');
      expect((await registry()).registries[0].problem).toMatch(/ООО a@sup\.ru: Поставщик заблокирован/);
      const held = await csv();
      expect([held.status, held.body.message]).toEqual([409, expect.stringMatching(/ООО a@sup\.ru[\s\S]*отмените реестр и сформируйте заново/)]);
      await post(shop.admin, `/admin/payouts/registry/${reg.id}/cancel`).expect(200);
      const next = (await create().expect(201)).body.registries[0];
      expect(next).toMatchObject({ rows: 1, problem: null });

      await post(shop.admin, `/admin/payouts/registry/${next.id}/paid`).expect(200);
      await setStatus('blocked', shop.supB.supplierId);
      expect((await registry()).registries[0].problem).toBeNull();
      await shop.admin.get(`/api/admin/payouts/registry/${next.id}/csv`).expect(200);
    });

    it('возвраты у заблокированного уменьшают удержанную сумму; нечего платить — так и сказано', async () => {
      const o = await sold();
      await setStatus('blocked');
      const refund = (itemQty: number, requestId: string) => post(shop.admin, `/admin/orders/${o.number}/shipments/1/refund`, { requestId, items: [{ itemId: o.item.id, qty: itemQty }], withDelivery: false, reason: 'Брак шва' }).expect(200);
      await refund(1, '11111111-1111-4111-8111-111111111111');
      expect(await pendingOf()).toMatchObject({ rows: 2, amount: 400_000 * 0.9, problem: expect.stringMatching(/удержана/) });
      await refund(1, '22222222-2222-4222-8222-222222222222');
      expect(await pendingOf()).toMatchObject({ rows: 3, amount: 0, problem: expect.stringMatching(/не положительный/) });
    });
  });

  describe('журнал', () => {
    it('заблокированный: статей и подборок нет нигде; приостановленный: статья остаётся, пустая подборка уходит из списков', async () => {
      const p = await product();
      const published = { status: 'published', publishedAt: new Date() } as const;
      const link = { create: { productId: p.id, position: 0 } };
      const other = await shop.prisma.product.findFirstOrThrow({ where: { supplierId: shop.supB.supplierId } });
      // Статья и подборка поставщика А ссылаются и на чужой товар: его страница не должна вести на закрытый материал
      await shop.prisma.article.create({ data: { ...published, supplierId: A, title: 'Уход за тканью', slug: 'uhod', body: '<p>Текст</p>', products: { create: [{ productId: p.id, position: 0 }, { productId: other.id, position: 1 }] } } });
      await shop.prisma.collection.create({ data: { ...published, supplierId: A, title: 'Костюмы', slug: 'kostyumy-a', products: link } });
      await shop.prisma.article.create({ data: { ...published, title: 'От редакции', slug: 'red', body: '<p>Текст</p>' } });
      await shop.prisma.collection.create({ data: { ...published, title: 'Выбор редакции', slug: 'red-col', products: { create: [{ productId: p.id, position: 0 }, { productId: other.id, position: 1 }] } } });
      const seen = async () => {
        const map = await get('/catalog/sitemap');
        const page = await get(`/catalog/products/${other.slug}`);
        const slugs = (rows: { slug: string }[]) => rows.map((x) => x.slug).sort();
        return {
          journal: slugs(await get('/journal')),
          sitemap: slugs([...map.articles, ...map.collections]),
          page: slugs([...page.articles, ...page.collections]),
          inCollection: page.collections.find((c: { slug: string }) => c.slug === 'red-col')?.count,
          direct: [(await anon().get('/api/journal/articles/uhod')).status, (await anon().get('/api/journal/collections/kostyumy-a')).status],
        };
      };
      expect(await seen()).toEqual({ journal: ['kostyumy-a', 'red', 'red-col', 'uhod'], sitemap: ['kostyumy-a', 'red', 'red-col', 'uhod'], page: ['red-col', 'uhod'], inCollection: 2, direct: [200, 200] });
      await setStatus('paused');
      expect(await seen()).toEqual({ journal: ['red', 'red-col', 'uhod'], sitemap: ['red', 'red-col', 'uhod'], page: ['red-col', 'uhod'], inCollection: 1, direct: [200, 200] });
      await setStatus('blocked');
      expect(await seen()).toEqual({ journal: ['red', 'red-col'], sitemap: ['red', 'red-col'], page: ['red-col'], inCollection: 1, direct: [404, 404] });
    });
  });
});
