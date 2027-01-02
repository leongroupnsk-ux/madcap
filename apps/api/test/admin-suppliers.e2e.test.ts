import { randomUUID } from 'node:crypto';
import { commissionRu } from '@aesculap/shared';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PromotionsService } from '../src/promotions/promotions.service';
import { OrdersService } from '../src/orders/orders.service';
import type { FakePaymentsProvider } from '../src/payments/fake.provider';
import { ORIGIN, PASSWORD, agent, bootApp, mails, makeUser, tokenFrom, type Agent, withCode } from './helpers';
import { DAY, HOUR, KAZAN, makeShop, type Shop } from './shop';

describe('поставщики в админке: список, карточка, статус, условия, реквизиты', () => {
  let app: INestApplication;
  let t: Shop;
  let owner: Agent;
  let support: Agent;
  let moderator: Agent;

  beforeAll(async () => {
    app = await bootApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    t = await makeShop(app);
    owner = t.admin;
    support = await staff('support');
    moderator = await staff('moderator');
  });

  const staff = async (staffRole: 'support' | 'moderator' | 'editor' | 'stylist') => {
    const a = await makeUser(app, `${staffRole}@staff.ru`, 'admin');
    await t.prisma.user.update({ where: { email: `${staffRole}@staff.ru` }, data: { staffRole } });
    return a;
  };
  const url = (id = t.supA.supplierId) => `/api/admin/suppliers/${id}`;
  const card = async (a = owner, id = t.supA.supplierId) => (await a.get(url(id)).expect(200)).body;
  const post = (a: Agent, path: string, body: object = {}) => a.post(path).set('Origin', ORIGIN).send(body);
  const put = (a: Agent, path: string, body: object) => a.put(path).set('Origin', ORIGIN).send(body);
  const status = (a: Agent, from: string, to: string, reason = 'Не отвечает на заказы') => post(a, `${url()}/status`, { from, to, reason });
  const terms = (a: Agent, commissionPct: number, vatCode: number, was = { commissionBp: 1000, vatCode: 1 }) => put(a, `${url()}/terms`, { commissionPct, vatCode, was });
  const requisites = (extra: object = {}) => ({ legalName: 'ООО Ромашка', inn: '7707083893', kpp: '', contactName: 'Ирина', contactPhone: '+7 999 123-45-67', contactEmail: 'a@sup.ru', ...extra });
  const supplier = (id = t.supA.supplierId) => t.prisma.supplier.findUniqueOrThrow({ where: { id } });
  const log = (action: string) => t.prisma.auditLog.findMany({ where: { action }, orderBy: { at: 'asc' } });
  const titles = async () => (await agent(app).get('/api/catalog/products')).body.items.map((i: { title: string }) => i.title);
  const fake = () => app.get(OrdersService).payments as FakePaymentsProvider;
  /** Неоплаченный заказ первого поставщика */
  const unpaid = async () => {
    const r = await post(t.buyer, '/api/orders', {
      lines: [{ variantId: t.va, qty: 1 }], recipient: { name: 'Елена Смирнова', phone: '+7 (999) 123-45-67', email: 'buyer@example.ru' }, delivery: { [t.supA.supplierId]: t.pvz },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { number: r.body.number as string, pay: r.body.confirmationUrl.split('/pay/test/')[1] as string };
  };
  const shipmentOf = (number: string) => t.prisma.shipment.findFirstOrThrow({ where: { order: { number }, supplierId: t.supA.supplierId }, include: { items: true, order: true } });

  // ─── статус ──────────────────────────────────────────────────────────

  it('приостановлен из карточки: товара нет на витрине сразу, текущий заказ поставщик исполняет, возобновление возвращает товар', async () => {
    process.env.CATALOG_CACHE = 'on';
    try {
      const o = await t.paid();
      const slug = (await t.prisma.product.findFirstOrThrow({ where: { title: 'Костюм' } })).slug;
      expect((await titles()).sort()).toEqual(['Костюм', 'Халат']);

      const r = await status(support, 'active', 'paused').expect(200);
      expect(r.body).toMatchObject({ status: 'paused', statusReason: 'Не отвечает на заказы', counters: { onSale: 0, published: 1, inWork: 1 } });
      expect(r.body.statusAt).toBeTruthy();
      expect(await titles()).toEqual(['Халат']);
      // Счётчик и порядок выдачи берутся из кэша каталога: смена статуса его сбрасывает
      const found = async (query = '') => (await agent(app).get(`/api/catalog/products${query}`)).body.total;
      expect([await found(), await found('?sort=price_asc')]).toEqual([1, 1]);
      expect((await agent(app).get(`/api/catalog/products/${slug}`)).status).toBe(404);
      await t.step(o.id, 'confirm', 'pack', 'waybill');
      expect(await t.load(o.id)).toMatchObject({ status: 'packed', cdekUuid: expect.any(String) });

      const back = await status(support, 'paused', 'active', '').expect(200);
      expect(back.body).toMatchObject({ status: 'active', statusReason: null, statusAt: null });
      expect((await titles()).sort()).toEqual(['Костюм', 'Халат']);
      expect([await found(), await found('?sort=price_asc')]).toEqual([2, 2]);
      expect((await log('supplier.status')).map((x) => x.data)).toEqual([{ from: 'active', to: 'paused', reason: 'Не отвечает на заказы' }, { from: 'paused', to: 'active' }]);
    } finally {
      process.env.CATALOG_CACHE = 'off';
    }
  });

  it('владельцы узнают о смене статуса: одно письмо с причиной и колокольчик, при блокировке — только письмо', async () => {
    // Вторая владелица выключила письма кабинета, третий заблокирован на площадке
    const [second, third] = await Promise.all(['second@sup.ru', 'third@sup.ru'].map((email) => t.prisma.user.create({ data: { email, passwordHash: '-', role: 'supplier_staff', emailVerifiedAt: new Date(), ...(email.startsWith('third') ? { blockedAt: new Date() } : {}) } })));
    for (const u of [second!, third!]) await t.prisma.supplierMember.create({ data: { supplierId: t.supA.supplierId, userId: u.id, role: 'owner' } });
    await t.prisma.notificationSetting.create({ data: { userId: second!.id, supplierId: t.supA.supplierId, email: false } });
    let from = mails(app).length;
    await status(owner, 'active', 'paused', 'Не подтверждаете заказы').expect(200);
    for (const to of ['a@sup.ru', 'second@sup.ru']) {
      const got = t.mailsTo(to, from);
      expect(got.map((m) => m.subject)).toEqual([expect.stringMatching(/^Продажи приостановлены: «ООО a@sup\.ru»/)]);
      expect(got[0]!.text).toContain('Причина: Не подтверждаете заказы');
      expect(got[0]!.text).toContain('Текущие заказы отправляйте как обычно.');
    }
    expect(t.mailsTo('third@sup.ru', from)).toEqual([]);
    expect(t.mailsTo('b@sup.ru', from)).toEqual([]);
    expect(await t.notices()).toContain('Продажи приостановлены');

    from = mails(app).length;
    const before = (await t.notices()).length;
    await status(owner, 'paused', 'blocked', 'Контрафакт').expect(200);
    const [letter, ...more] = t.mailsTo('a@sup.ru', from);
    expect(more).toEqual([]);
    expect(letter!.subject).toMatch(/^Кабинет поставщика заблокирован/);
    expect(letter!.text).toContain('Причина: Контрафакт');
    expect(letter!.text).not.toContain('/supplier');
    expect(await t.notices()).toHaveLength(before);

    from = mails(app).length;
    await status(owner, 'blocked', 'active', '').expect(200);
    expect(t.mailsTo('a@sup.ru', from)[0]!.subject).toMatch(/^Кабинет снова открыт, продажи возобновлены/);
    expect(t.mailsTo('a@sup.ru', from)[0]!.text).toMatch(/Кабинет и API снова открыты\.[\s\S]*видны покупателям/);
  });

  it('смена статуса: причина обязательна, устаревший статус не перезаписывается, из двух решений сразу проходит одно', async () => {
    const bad = await status(owner, 'active', 'paused', ' ');
    expect(bad.status).toBe(400);
    expect(bad.body.errors.reason).toBe('Укажите причину');
    expect((await status(owner, 'active', 'active')).status).toBe(400);
    expect((await post(owner, `${url(randomUUID())}/status`, { from: 'active', to: 'paused', reason: 'Причина' })).status).toBe(404);
    const both = await Promise.all([status(owner, 'active', 'paused'), status(owner, 'active', 'blocked')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const now = (await supplier()).status;
    expect(both.find((r) => r.status === 409)!.body.message).toBe(`Статус уже изменили: сейчас «${now === 'paused' ? 'Приостановлен' : 'Заблокирован'}». Обновите страницу.`);
    expect(await log('supplier.status')).toHaveLength(1);
  });

  it('вернуть продажи — не значит показать товары: без подключённых выплат их на витрине нет, и окно с письмом об этом говорят', async () => {
    await status(owner, 'active', 'paused').expect(200);
    expect((await support.get(`${url()}/impact`)).body).toMatchObject({ onSale: 0, ready: 1, hiddenByPayouts: false });
    await t.prisma.supplier.update({ where: { id: t.supA.supplierId }, data: { payoutStatus: 'in_review' } });
    expect((await support.get(`${url()}/impact`)).body).toMatchObject({ onSale: 0, ready: 0, hiddenByPayouts: true });
    const from = mails(app).length;
    await status(support, 'paused', 'active', '').expect(200);
    expect(await titles()).toEqual(['Халат']);
    expect(t.mailsTo('a@sup.ru', from)[0]!.text).toContain('Товары появятся на витрине, когда будут подключены выплаты.');
  });

  it('окно подтверждения: сколько чего затронет смена статуса', async () => {
    await t.prisma.productVariant.update({ where: { id: t.va }, data: { stock: 20 } });
    await unpaid();
    const fresh = await t.paid();
    const packed = await t.paid();
    await t.step(packed.id, 'confirm', 'pack');
    const moving = await t.paid();
    await t.prisma.shipment.update({ where: { id: moving.id }, data: { status: 'in_transit', handedOverAt: new Date() } });
    const done = await t.paid();
    await t.prisma.shipment.update({ where: { id: done.id }, data: { status: 'delivered', deliveredAt: new Date() } });
    await post(t.buyer, `/api/orders/${done.number}/shipments/1/return`, { items: [{ itemId: done.item.id, qty: 1 }], reason: 'Не подошёл размер', kind: 'fit' }).expect(200);
    await t.prisma.payout.updateMany({ where: { shipmentId: done.id }, data: { manual: true } });
    const s = await t.load(fresh.id);
    expect((await support.get(`${url()}/impact`).expect(200)).body).toEqual({
      status: 'active', onSale: 1, ready: 1, hiddenByPayouts: false, unpaid: 1, fresh: { count: 1, sum: s.goodsTotal + s.deliveryPrice }, toShip: 1, onTheWay: 1, returns: 1, requested: 1, toSendBack: 0, registry: 720000, formed: 0, owners: 1,
    });
    // Чужие заказы в счёт не идут
    expect((await support.get(`${url(t.supB.supplierId)}/impact`)).body).toMatchObject({ unpaid: 0, fresh: { count: 0, sum: 0 }, toShip: 0, onTheWay: 0, returns: 0, registry: 0 });
  });

  // ─── права ───────────────────────────────────────────────────────────

  it('роли: пауза — поддержка и владелец, блокировка, условия, реквизиты и счёт — только владелец', async () => {
    const editor = await staff('editor');
    const stylist = await staff('stylist');
    const all: [string, Agent][] = [['owner', owner], ['support', support], ['moderator', moderator], ['editor', editor], ['stylist', stylist], ['buyer', t.buyer], ['supplier', t.supA.agent]];
    const allowed = async (call: (a: Agent) => Promise<{ status: number }>, before?: () => Promise<unknown>) => {
      const ok: string[] = [];
      for (const [name, a] of all) {
        await before?.();
        const { status } = await call(a);
        expect([200, 403], `${name}: ${status}`).toContain(status);
        if (status === 200) ok.push(name);
      }
      return ok;
    };
    const set = (status: 'pending' | 'active' | 'paused' | 'blocked') => () => t.prisma.supplier.update({ where: { id: t.supA.supplierId }, data: { status } });

    expect(await allowed((a) => a.get('/api/admin/suppliers'))).toEqual(['owner', 'support', 'moderator']);
    expect(await allowed((a) => a.get(url()))).toEqual(['owner', 'support', 'moderator']);
    expect(await allowed((a) => a.get(`${url()}/impact`))).toEqual(['owner', 'support']);
    expect(await allowed((a) => status(a, 'active', 'paused'), set('active'))).toEqual(['owner', 'support']);
    expect(await allowed((a) => status(a, 'paused', 'active'), set('paused'))).toEqual(['owner', 'support']);
    expect(await allowed((a) => status(a, 'active', 'blocked'), set('active'))).toEqual(['owner']);
    expect(await allowed((a) => status(a, 'paused', 'blocked'), set('paused'))).toEqual(['owner']);
    expect(await allowed((a) => status(a, 'blocked', 'active'), set('blocked'))).toEqual(['owner']);
    expect(await allowed((a) => status(a, 'blocked', 'paused'), set('blocked'))).toEqual(['owner']);
    expect(await allowed((a) => status(a, 'pending', 'active'), set('pending'))).toEqual(['owner']);
    // Назвать заблокированного приостановленным поддержке не поможет
    await set('blocked')();
    expect((await status(support, 'paused', 'active')).status).toBe(409);
    expect((await supplier()).status).toBe('blocked');
    await set('active')();

    expect(await allowed((a) => terms(a, 10, 1))).toEqual(['owner']);
    expect(await allowed((a) => put(a, `${url()}/requisites`, requisites()))).toEqual(['owner']);
    expect(await allowed((a) => post(a, `/api/admin/payouts/${t.supA.supplierId}/activate`, { accountId: 'acc-0' }))).toEqual(['owner']);
  });

  it('карточка показывает роли только её разделы: модератору — без денег и реквизитов выплат, история — владельцу', async () => {
    await t.prisma.supplier.update({ where: { id: t.supA.supplierId }, data: { payoutLegalName: 'ООО Выплаты', payoutInn: '7707083893', payoutAccount: '40702810900000012345', payoutBik: '044525225', ymlFeedUrl: 'https://user:secret@shop.example.ru/feed.yml?key=secret' } });
    await t.paid();
    await status(owner, 'active', 'paused').expect(200);
    const full = await card(owner);
    expect(full.payout).toMatchObject({ accountId: 'acc-0', details: { account: '•••• 2345' }, month: { goods: 800000, commission: 80000, transferred: 720000 } });
    expect(full.can).toEqual({ pause: true, terms: true, orders: true, payouts: true, moderation: true, users: true });
    expect(full.history.map((h: { title: string; text: string | null; actor: string }) => [h.title, h.text, h.actor])).toEqual([
      ['Статус', 'Работает → Приостановлен. Причина: Не отвечает на заказы', 'admin@example.ru'],
      ['Заявка одобрена, кабинет открыт', null, 'admin@example.ru'],
    ]);
    expect(await card(support)).toMatchObject({ history: null, payout: { details: { account: '•••• 2345' } }, can: { pause: true, terms: false, orders: true } });
    const m = await card(moderator);
    expect(m).toMatchObject({ payout: null, history: null, can: { pause: false, terms: false, orders: false, payouts: false, moderation: true, users: false } });
    for (const c of [full, m]) {
      expect(c.catalog.feed).toBe('shop.example.ru');
      expect(JSON.stringify(c)).not.toMatch(/secret|40702810900000012345/);
    }
    expect((await owner.get(url('не-id'))).status).toBe(400);
    expect((await owner.get(url(randomUUID()))).status).toBe(404);
  });

  // ─── условия ─────────────────────────────────────────────────────────

  it('новая комиссия — только для следующих заказов: повтор оплаты и возврат идут по прежней', async () => {
    const old = await t.paid();
    const waiting = await unpaid();
    const from = mails(app).length;
    const r = await terms(owner, 12.5, 1).expect(200);
    expect(r.body).toMatchObject({ terms: { commissionBp: 1250, vatCode: 1 } });
    expect(r.body.history[0]).toMatchObject({ title: 'Условия', text: 'Комиссия площадки: 10% → 12,5%' });
    const [letter, ...more] = t.mailsTo('a@sup.ru', from);
    expect(more).toEqual([]);
    expect(letter!.text).toContain('Комиссия площадки: 10% → 12,5%');
    expect(letter!.text).not.toContain('НДС в чеках');
    expect(await t.notices()).toContain('Изменились условия');

    await post(agent(app), `/api/payments/test/${waiting.pay}`, { result: 'fail' }).expect(200);
    const again = (await post(t.buyer, `/api/orders/${waiting.number}/pay`).expect(200)).body.confirmationUrl.split('/pay/test/')[1];
    expect((await fake().load(again)).request.transfers).toMatchObject([{ amount: 400000, platformFee: 40000 }]);
    const next = await t.paid();
    expect((await t.load(next.id)).items[0]).toMatchObject({ commissionBp: 1250 });
    expect(await t.load(next.id)).toMatchObject({ commissionBp: 1250, commission: 100000 });

    await post(t.buyer, `/api/orders/${old.number}/cancel`).expect(200);
    expect(await t.prisma.refund.findFirstOrThrow({ where: { shipmentId: old.id } })).toMatchObject({ goodsAmount: 800000, commission: 80000 });
    // Поставщик видит, по какой комиссии прошла каждая продажа: прежние продажи — не «акция»
    const rows = (await t.supA.agent.get('/api/supplier/payouts')).body.items as { number: string; baseBp: number }[];
    expect(rows.filter((x) => x.number === `${old.number}-1`).map((x) => x.baseBp)).toEqual([1000, 1000]);
    expect(rows.find((x) => x.number === `${next.number}-1`)!.baseBp).toBe(1250);
  });

  it('НДС: чек возврата и повторной оплаты повторяет ставку заказа, новый заказ — с новой', async () => {
    const old = await t.paid();
    const waiting = await unpaid();
    await terms(owner, 10, 11).expect(200);
    const receipt = (r: { items: { vatCode: number; subject: string }[] }) => r.items.filter((i) => i.subject === 'commodity').map((i) => i.vatCode);

    await post(agent(app), `/api/payments/test/${waiting.pay}`, { result: 'fail' }).expect(200);
    const again = (await post(t.buyer, `/api/orders/${waiting.number}/pay`).expect(200)).body.confirmationUrl.split('/pay/test/')[1];
    expect(receipt((await fake().load(again)).request.receipt)).toEqual([1]);

    const paymentOf = async (orderId: string) => (await t.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).paymentId!;
    await post(t.buyer, `/api/orders/${old.number}/cancel`).expect(200);
    expect(receipt((await fake().load(await paymentOf(old.orderId))).refunds[0]!.receipt)).toEqual([1]);

    const next = await t.paid();
    expect((await t.load(next.id)).vatCode).toBe(11);
    expect(receipt((await fake().load(await paymentOf(next.orderId))).request.receipt)).toEqual([11]);
    // У отправления без записанной ставки — нынешняя ставка поставщика
    await t.prisma.shipment.update({ where: { id: next.id }, data: { vatCode: null } });
    await terms(owner, 10, 7, { commissionBp: 1000, vatCode: 11 }).expect(200);
    await post(t.buyer, `/api/orders/${next.number}/cancel`).expect(200);
    expect(receipt((await fake().load(await paymentOf(next.orderId))).refunds[0]!.receipt)).toEqual([7]);
  });

  it('условия: чужая правка не затирается, неверные значения и сохранение без перемен ничего не меняют', async () => {
    const both = await Promise.all([terms(owner, 8, 1), terms(owner, 9, 1)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const { commissionBp } = await supplier();
    expect((await terms(owner, 7, 1)).body.message).toBe('Условия уже изменил другой сотрудник. Обновите страницу.');
    const was = { commissionBp, vatCode: 1 };
    for (const [pct, vat] of [[31, 1], [-1, 1], [10.555, 1], [10, 4], [10, 99]] as const) expect((await terms(owner, pct, vat, was)).status, `${pct} / ${vat}`).toBe(400);
    const from = mails(app).length;
    await terms(owner, commissionBp / 100, 1, was).expect(200);
    expect(mails(app)).toHaveLength(from);
    expect(await log('supplier.terms')).toHaveLength(1);
    expect((await supplier()).commissionBp).toBe(commissionBp);
    // Отменённая ставка из прежних данных: карточка её показывает, сохранить можно только с действующей
    await t.prisma.supplier.update({ where: { id: t.supA.supplierId }, data: { vatCode: 4 } });
    expect((await card()).terms.vatCode).toBe(4);
    expect((await terms(owner, 8, 4, { commissionBp, vatCode: 4 })).status).toBe(400);
    const fixed = await terms(owner, commissionBp / 100, 11, { commissionBp, vatCode: 4 }).expect(200);
    expect(fixed.body.history[0].text).toBe('НДС в чеках: 20% (ставка отменена) → 22%');
  });

  it('в акции поставщик платит меньшую из двух комиссий и видит её в условиях', async () => {
    const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
    const productId = (await t.prisma.product.findFirstOrThrow({ where: { title: 'Костюм' } })).id;
    await t.prisma.supplier.update({ where: { id: t.supA.supplierId }, data: { commissionBp: 500 } });
    const from = mails(app).length;
    const { id } = (await post(owner, '/api/admin/promotions', {
      name: 'Неделя хирурга', badge: 'Неделя', minDiscountPct: 15, commissionPct: 8, applyFrom: iso(-DAY), applyTo: iso(2 * DAY), startsAt: iso(3 * DAY), endsAt: iso(10 * DAY), onHomepage: true,
    }).expect(201)).body as { id: string };
    expect(t.mailsTo('a@sup.ru', from)[0]!.text).toContain('комиссия ваша обычная, 5%.');
    expect(t.mailsTo('b@sup.ru', from)[0]!.text).toContain('комиссия 8% вместо 10% на время акции.');
    const seen = async (a: Agent) => (await a.get('/api/supplier/promotions')).body[0].commissionBp;
    expect([await seen(t.supA.agent), await seen(t.supB.agent)]).toEqual([500, 800]);
    expect((await owner.get('/api/admin/promotions')).body[0].commissionBp).toBe(800);

    await t.prisma.promotionProduct.create({ data: { promotionId: id, productId, supplierId: t.supA.supplierId, discountPct: 20, status: 'approved' } });
    await t.prisma.promotion.update({ where: { id }, data: { startsAt: new Date(Date.now() - 1000) } });
    await app.get(PromotionsService).reprice();
    const low = await t.load((await t.paid()).id);
    expect(low).toMatchObject({ goodsTotal: 640000, commission: 32000, items: [{ commissionBp: 500, promotionId: id }] });
    await terms(owner, 10, 1, { commissionBp: 500, vatCode: 1 }).expect(200);
    expect((await t.load((await t.paid()).id)).items[0]).toMatchObject({ commissionBp: 800 });
    // Условия поставщика — не для покупателя
    const line = (await post(agent(app), '/api/cart/check', { lines: [{ variantId: t.va, qty: 1 }] }).expect(200)).body.items[0];
    expect(line).toMatchObject({ price: 320000 });
    expect(line).not.toHaveProperty('commissionBp');
  });

  it('процент комиссии в кабинете: акция — только когда удержали меньше обычного, копейка округления и возврат одной доставки — не акция', () => {
    expect(commissionRu(80000, 800000, 1000)).toBe('10%');
    expect(commissionRu(-33, -333, 1000)).toBe('10%');
    expect(commissionRu(1235, 9875, 1250)).toBe('12,5%');
    expect(commissionRu(-70000, -800000, 1000)).toBe('8,75%, акция');
    expect(commissionRu(0, 0, 1000)).toBe('10%');
    // Прежние заказы в акции с комиссией выше обычной — показываем, сколько удержали
    expect(commissionRu(8000, 100000, 500)).toBe('8%');
  });

  // ─── реквизиты ───────────────────────────────────────────────────────

  it('реквизиты: правка видна на странице товара и в истории, ИНН меняется, только пока нет заказов', async () => {
    const save = (extra: object) => put(owner, `${url()}/requisites`, requisites(extra));
    expect((await save({ inn: '7707083894' })).body.errors.inn).toMatch(/Проверьте ИНН/);
    expect((await save({ inn: '500100732259', kpp: '770701001' })).body.errors.kpp).toBe('У ИП нет КПП');
    const taken = await save({ inn: '7736050003' });
    expect(taken.status).toBe(409);
    expect(taken.body.errors.inn).toBe('Поставщик с ИНН 7736050003 уже подключён');
    expect((await supplier()).legalName).toBe('ООО a@sup.ru');

    const ok = await save({ inn: '500100732259', legalName: 'ИП Ромашкина', contactPhone: '+7 999 000-00-01' }).expect(200);
    expect(ok.body).toMatchObject({ legalName: 'ИП Ромашкина', inn: '500100732259', kpp: '', innLocked: false, contact: { phone: '+79990000001' } });
    expect(ok.body.history[0]).toMatchObject({ title: 'Реквизиты и контакты', text: 'Юрлицо: ООО a@sup.ru → ИП Ромашкина; ИНН: 7707083893 → 500100732259; Телефон: +79991234567 → +79990000001' });
    const slug = (await t.prisma.product.findFirstOrThrow({ where: { title: 'Костюм' } })).slug;
    expect(JSON.stringify((await agent(app).get(`/api/catalog/products/${slug}`)).body)).toContain('ИП Ромашкина');

    await t.paid();
    const locked = await save({ inn: '7707083893' });
    expect(locked.status).toBe(409);
    expect(locked.body.errors.inn).toMatch(/есть заказы/);
    expect((await card()).innLocked).toBe(true);
    // Остальное менять можно; то же самое второй раз — не правка
    const same = { inn: '500100732259', legalName: 'ИП Ромашкина (новое имя)' };
    await save(same).expect(200);
    await save(same).expect(200);
    expect(await log('supplier.requisites')).toHaveLength(2);
  });

  it('ИНН не меняется под заказом, который оформляют в этот момент', async () => {
    let done: Promise<{ status: number }> | undefined;
    await t.prisma.$transaction(async (tx) => {
      const order = await tx.order.create({ data: { number: 'гонка', userId: (await tx.user.findUniqueOrThrow({ where: { email: 'buyer@example.ru' } })).id, goodsTotal: 1, deliveryTotal: 0, total: 1, recipientName: 'Е', recipientPhone: '+7', recipientEmail: 'e@e.ru', expiresAt: new Date(Date.now() + HOUR) } });
      await tx.shipment.create({ data: { orderId: order.id, no: 1, supplierId: t.supA.supplierId, deliveryType: 'pvz', tariffCode: 136, cityCode: KAZAN, address: 'Казань', deliveryPrice: 0, periodMin: 1, periodMax: 2, goodsTotal: 1, commissionBp: 1000, commission: 0 } });
      done = put(owner, `${url()}/requisites`, requisites({ inn: '500100732259' })).then((r) => r);
      await new Promise((r) => setTimeout(r, 400));
    });
    expect((await done!).status).toBe(409);
    expect((await supplier()).inn).toBe('7707083893');
  });

  it('реквизиты выплат в карточке: заявка рядом с действующим счётом, решение и история — словами; без заявки можно внести ID вручную', async () => {
    const proof = await withCode(app, 'a@sup.ru');
    await t.prisma.supplier.update({ where: { id: t.supA.supplierId }, data: { payoutLegalName: 'ООО Тест', payoutInn: '7707083893', payoutAccount: '40702810900000012345', payoutBik: '044525225' } });
    const send = (account: string) => put(t.supA.agent, '/api/supplier/payouts/details', { legalName: 'ООО Тест', inn: '7707083893', account, bik: '044525225', ...proof() }).expect(200);
    const decide = (path: string, body: object) => post(owner, `/api/admin/payouts/${path}`, body);
    await send('40702810900000066666');
    await send('40702810900000077777');
    const { payout, ...rest } = await card();
    expect(rest).toMatchObject({ payoutStatus: 'active', hiddenByPayouts: false });
    expect(payout).toMatchObject({ accountId: 'acc-0', details: { account: '•••• 2345' }, request: { account: '•••• 7777', author: 'a@sup.ru' } });
    expect((await decide(`${t.supA.supplierId}/activate`, { accountId: 'acc-new' })).body.message).toBe('Поставщик прислал реквизиты. Сначала примите решение по его заявке.');
    await decide(`requests/${payout.request.id}/approve`, { accountId: 'acc-new' }).expect(200);
    await send('40702810900000088888');
    await decide(`requests/${(await card()).payout.request.id}/reject`, { reason: 'Счёт чужой организации' }).expect(200);
    const last = (await send('40702810900000099999')).body.request;
    await post(t.supA.agent, `/api/supplier/payouts/requests/${last.id}/withdraw`).expect(200);
    await decide(`${t.supA.supplierId}/activate`, { accountId: 'acc-2' }).expect(200);

    const c = await card();
    expect(c.payout).toMatchObject({ accountId: 'acc-2', details: { account: '•••• 7777' }, request: null });
    const line = (account: string) => `ИНН 7707083893, счёт •••• ${account}, БИК 044525225`;
    expect(c.history.map((h: { title: string; text: string }) => [h.title, h.text])).toEqual([
      ['Выплаты подключены', 'ID получателя ЮKassa: acc-new → acc-2'],
      ['Поставщик отозвал заявку на реквизиты', line('9999')],
      ['Поставщик прислал реквизиты выплат', line('9999')],
      ['Реквизиты выплат отклонены', `${line('8888')}. Причина: Счёт чужой организации`],
      ['Поставщик прислал реквизиты выплат', line('8888')],
      ['Реквизиты выплат одобрены', `${line('7777')}. ID получателя ЮKassa: acc-0 → acc-new`],
      ['Поставщик прислал реквизиты выплат', `${line('7777')}. Вместо заявки на счёт •••• 6666`],
      ['Поставщик прислал реквизиты выплат', line('6666')],
      ['Заявка одобрена, кабинет открыт', null],
    ]);
    expect((await decide(`${randomUUID()}/activate`, { accountId: 'acc-new' })).status).toBe(404);
  });

  // ─── список и связи ──────────────────────────────────────────────────

  it('список: числа по каждому поставщику, проблемные сверху, фильтры и поиск; запросов не больше от числа поставщиков', async () => {
    const list = async (query = '') => (await support.get(`/api/admin/suppliers${query}`).expect(200)).body.items as { id: string; legalName: string; overdue: number }[];
    const names = async (query: string) => (await list(query)).map((s) => s.legalName);
    expect(await names('')).toEqual(['ООО a@sup.ru', 'ООО b@sup.ru']);
    expect(await names('?filter=attention')).toEqual([]);

    const late = await t.paid({ both: true });
    const b = await t.prisma.shipment.findFirstOrThrow({ where: { orderId: late.orderId, supplierId: t.supB.supplierId }, include: { items: true } });
    await t.prisma.shipment.update({ where: { id: b.id }, data: { paidAt: new Date(Date.now() - 25 * HOUR) } });
    const done = await t.paid({ both: true });
    const bDone = await t.prisma.shipment.findFirstOrThrow({ where: { orderId: done.orderId, supplierId: t.supB.supplierId }, include: { items: true } });
    await t.prisma.shipment.update({ where: { id: bDone.id }, data: { status: 'delivered', deliveredAt: new Date() } });
    await post(t.buyer, `/api/orders/${done.number}/shipments/2/return`, { items: [{ itemId: bDone.items[0]!.id, qty: 1 }], reason: 'Не подошёл размер', kind: 'fit' }).expect(200);
    const pb = await t.prisma.product.findFirstOrThrow({ where: { title: 'Халат' } });
    await t.prisma.productRevision.create({ data: { productId: pb.id, data: {} } });
    await t.prisma.article.create({ data: { supplierId: t.supB.supplierId, slug: 'statya', title: 'Статья', status: 'pending' } });

    const both = await list();
    expect(both.map((s) => s.legalName)).toEqual(['ООО b@sup.ru', 'ООО a@sup.ru']);
    expect(both[0]).toMatchObject({ status: 'active', payoutStatus: 'active', commissionBp: 1000, vatCode: 1, onSale: 1, published: 1, moderation: 2, inWork: 1, overdue: 1, returns: 1 });
    expect(both[1]).toMatchObject({ onSale: 1, published: 1, moderation: 0, inWork: 2, overdue: 0, returns: 0 });
    expect(await names('?filter=attention')).toEqual(['ООО b@sup.ru']);

    await status(owner, 'active', 'paused').expect(200);
    await t.prisma.supplier.update({ where: { id: t.supB.supplierId }, data: { payoutRequests: { create: { legalName: 'ООО Б', inn: '7736050003', account: '40702810900000012345', bik: '044525225' } } } });
    expect(await names('?filter=paused')).toEqual(['ООО a@sup.ru']);
    expect(await names('?filter=active')).toEqual(['ООО b@sup.ru']);
    expect(await names('?filter=blocked')).toEqual([]);
    expect(await names('?filter=in_review')).toEqual(['ООО b@sup.ru']);
    for (const q of ['7736050003', 'ооо b', 'B@SUP.RU']) expect(await names(`?q=${encodeURIComponent(q)}`), q).toEqual(['ООО b@sup.ru']);
    await t.prisma.supplier.update({ where: { id: t.supB.supplierId }, data: { contactPhone: '+79995550101' } });
    expect(await names(`?q=${encodeURIComponent('8 (999) 555-01-01')}`)).toEqual(['ООО b@sup.ru']);

    const calls = async (query: string) => {
      const spies = [vi.spyOn(t.prisma.shipment, 'groupBy'), vi.spyOn(t.prisma.product, 'groupBy'), vi.spyOn(t.prisma.supplier, 'findMany')];
      await list(query);
      const n = spies.map((s) => s.mock.calls.length);
      for (const s of spies) s.mockRestore();
      return n;
    };
    expect(await calls('')).toEqual(await calls('?q=7736050003'));
    expect(await calls('')).toEqual([3, 3, 1]);
  });

  it('заказы поставщика: фильтр берёт проблему его отправления, а не соседнего; ссылки ведут на карточку', async () => {
    const o = await t.paid({ both: true });
    await t.paid();
    await t.prisma.shipment.updateMany({ where: { orderId: o.orderId, supplierId: t.supB.supplierId }, data: { paidAt: new Date(Date.now() - 25 * HOUR) } });
    const numbers = async (query: string) => (await support.get(`/api/admin/orders?${query}`).expect(200)).body.map((x: { number: string }) => x.number);
    expect(await numbers(`supplier=${t.supA.supplierId}`)).toHaveLength(2);
    expect(await numbers(`supplier=${t.supB.supplierId}`)).toEqual([o.number]);
    expect(await numbers(`supplier=${t.supB.supplierId}&status=problem`)).toEqual([o.number]);
    expect(await numbers(`supplier=${t.supA.supplierId}&status=problem`)).toEqual([]);
    expect(await numbers('status=problem')).toEqual([o.number]);
    expect((await support.get('/api/admin/orders?supplier=чужой')).status).toBe(400);

    expect((await support.get(`/api/admin/orders/${o.number}`)).body.shipments.map((s: { supplierId: string }) => s.supplierId).sort()).toEqual([t.supA.supplierId, t.supB.supplierId].sort());
    expect((await support.get('/api/admin/users?q=a@sup.ru')).body[0].suppliers).toEqual([{ id: t.supA.supplierId, legalName: 'ООО a@sup.ru' }]);
    const [app1] = (await moderator.get('/api/admin/applications?status=approved')).body;
    expect([t.supA.supplierId, t.supB.supplierId]).toContain(app1.supplierId);
    expect(app1).not.toHaveProperty('ip');
  });

  it('сотрудники поставщика: истёкшее приглашение отправляют ещё раз, действует ссылка из нового письма', async () => {
    await post(t.supA.agent, '/api/supplier/members', { email: 'new@sup.ru', role: 'warehouse' }).expect(201);
    const user = await t.prisma.user.findUniqueOrThrow({ where: { email: 'new@sup.ru' } });
    const old = tokenFrom(t.mailsTo('new@sup.ru').at(-1)!.text);
    const member = async (email = 'new@sup.ru') => (await card(support)).members.find((m: { email: string }) => m.email === email);
    expect(await member()).toMatchObject({ role: 'warehouse', invite: 'sent', blocked: false, lastActiveAt: null });
    await t.prisma.authToken.updateMany({ where: { userId: user.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await member()).toMatchObject({ invite: 'expired' });

    const resend = (id = user.id) => post(moderator, `${url()}/members/${id}/invite`);
    await resend().expect(200);
    expect(await member()).toMatchObject({ invite: 'sent' });
    expect((await resend()).status).toBe(429);
    const fresh = tokenFrom(t.mailsTo('new@sup.ru').at(-1)!.text);
    expect(fresh).not.toBe(old);
    const accept = (token: string) => post(agent(app), '/api/auth/accept-invite', { token, password: PASSWORD, passwordRepeat: PASSWORD });
    expect((await accept(old)).status).toBe(400);
    await accept(fresh).expect(200);
    expect(await member()).toMatchObject({ invite: null });
    expect((await resend()).body.message).toMatch(/уже задал пароль/);
    expect((await card()).history[0]).toMatchObject({ title: 'Приглашение отправлено ещё раз', text: 'new@sup.ru' });

    await t.prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: null, blockedAt: new Date(), blockReason: 'Уволен' } });
    expect(await member()).toMatchObject({ blocked: true, blockReason: 'Уволен' });
    const from = mails(app).length;
    expect((await resend()).status).toBe(400);
    const stranger = await t.prisma.user.findUniqueOrThrow({ where: { email: 'b@sup.ru' } });
    expect((await resend(stranger.id)).status).toBe(404);
    expect(mails(app)).toHaveLength(from);
  });
});
