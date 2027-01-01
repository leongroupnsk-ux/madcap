import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertService } from '../src/common/alert.service';
import { PrismaService } from '../src/common/prisma.service';
import { StockService } from '../src/common/stock.service';
import { DeliveryService } from '../src/delivery/delivery.service';
import { ShippingService } from '../src/orders/shipping.service';
import { mergeVariants } from '../src/products/variant-moves';
import { ORIGIN, agent, bootApp, dictionaries, fileServer, mails, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

const CITY = 424;

/** Г1, Г9: проданное не возвращается в продажу ни фидом, ни карточкой, ни отказом «нет в наличии» */
describe('остатки: доступно = остаток поставщика минус открытые заказы', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let server: Awaited<ReturnType<typeof fileServer>>;
  let admin: Agent;
  let sup: { agent: Agent; supplierId: string };
  let buyer: Agent;
  let other: Agent;
  let feed = '';

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
    server = await fileServer({ '/feed.xml': async () => ({ type: 'application/xml', body: feed }) });
  });
  afterAll(async () => {
    await server.close();
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    admin = await makeUser(app, 'admin@example.ru', 'admin');
    sup = await makeSupplier(app, admin, 'a@sup.ru', '7707083893');
    await prisma.supplier.update({ where: { id: sup.supplierId }, data: { payoutStatus: 'active', yookassaAccountId: 'acc-a' } });
    buyer = await makeUser(app, 'buyer@example.ru');
    other = await makeUser(app, 'other@example.ru');
  });

  const doc = (counts: Record<string, number>, date?: Date) =>
    `<?xml version="1.0"?><yml_catalog${date ? ` date="${date.toISOString()}"` : ''}><shop><categories><category id="1">Халаты</category></categories><offers>` +
    Object.entries(counts)
      .map(([sku, n]) => `<offer id="${sku}" group_id="G1"><name>Халат «Доктор»</name><vendor>Форма</vendor><price>3000</price><categoryId>1</categoryId><param name="Размер">${sku.slice(2)}</param><param name="Цвет">Белый</param><count>${n}</count><weight>0.5</weight><dimensions>30/25/5</dimensions></offer>`)
      .join('') +
    '</offers></shop></yml_catalog>';
  const sync = async (counts: Record<string, number>, date?: Date) => {
    feed = doc(counts, date);
    const r = (await prisma.supplier.findUniqueOrThrow({ where: { id: sup.supplierId } })).ymlFeedUrl
      ? await sup.agent.post('/api/supplier/import/feed/sync').set('Origin', ORIGIN)
      : await sup.agent.put('/api/supplier/import/feed').set('Origin', ORIGIN).send({ url: `${server.base}/feed.xml` });
    const job = (await sup.agent.get(`/api/supplier/import/${r.body.id}`)).body;
    expect(job.status, JSON.stringify(job)).toBe('applied');
    await prisma.product.updateMany({ data: { moderationStatus: 'published', publishedAt: new Date() } });
    return job;
  };
  const variant = (sku: string) => prisma.productVariant.findFirstOrThrow({ where: { sku } });
  const buy = async (who: Agent, items: Record<string, number>) => {
    const lines = await Promise.all(Object.entries(items).map(async ([sku, qty]) => ({ variantId: (await variant(sku)).id, qty })));
    return who.post('/api/orders').set('Origin', ORIGIN).send({
      lines,
      recipient: { name: 'Елена Смирнова', phone: '+7 (999) 123-45-67', email: 'buyer@example.ru' },
      delivery: { [sup.supplierId]: { type: 'courier', cityCode: CITY, city: 'Казань', street: 'ул. Баумана, 5' } },
    });
  };
  const paid = async (items: Record<string, number>) => {
    const r = await buy(buyer, items);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await agent(app).post(`/api/payments/test/${r.body.confirmationUrl.split('/pay/test/')[1]}`).set('Origin', ORIGIN).send({ result: 'card' }).expect(200);
    return prisma.shipment.findFirstOrThrow({ where: { order: { number: r.body.number } }, include: { items: true } });
  };
  const step = (id: string, name: string, body: object = {}) => sup.agent.post(`/api/supplier/orders/${id}/${name}`).set('Origin', ORIGIN).send(body).expect(200);
  /** Посылку сдали: СДЭК принял её и везёт */
  const accepted = async (id: string) => {
    for (let i = 0; i < 5; i++) {
      await app.get(ShippingService).sync(id);
      if ((await prisma.shipment.findUniqueOrThrow({ where: { id } })).handedOverAt) return;
    }
    throw new Error('СДЭК не принял посылку');
  };
  /** СДЭК принял посылку в этот момент, а мы узнали о нём только сейчас */
  const acceptedAt = (at: Date) =>
    vi.spyOn(app.get(DeliveryService).provider, 'getOrder').mockResolvedValue({ trackNo: null, statusCode: 'RECEIVED_AT_SHIPMENT_WAREHOUSE', statusName: 'Принят', status: 'in_transit', acceptedAt: at });
  const cancelByAdmin = async (orderId: string) => {
    const { number } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    await admin.post(`/api/admin/orders/${number}/shipments/1/cancel`).set('Origin', ORIGIN).send({ reason: 'Покупатель отказался' }).expect(200);
    return number;
  };
  /** Накладная есть, а посылку ещё не сдали */
  const cancelNotHandedOver = async (orderId: string) => {
    const spy = vi.spyOn(app.get(DeliveryService).provider, 'getOrder').mockResolvedValue({ trackNo: null, statusCode: 'CREATED', statusName: 'Создан', status: null });
    const number = await cancelByAdmin(orderId);
    spy.mockRestore();
    return number;
  };
  const counts = async (sku: string) => {
    const v = await variant(sku);
    return [v.stock, v.reserved, v.available];
  };

  it('последняя вещь продана, пришёл старый фид — второй заказ не оформляется', async () => {
    await sync({ 'H-M': 1, 'H-L': 5 });
    const old = new Date();
    const s = await paid({ 'H-M': 1 });
    expect(await counts('H-M')).toEqual([1, 1, 0]);

    // Фид о заказе не знает и повторяет прежний остаток — и пока заказ собирают…
    await sync({ 'H-M': 1, 'H-L': 5 });
    expect(await counts('H-M')).toEqual([1, 1, 0]);
    const second = await buy(other, { 'H-M': 1 });
    expect([second.status, second.body.code]).toEqual([409, 'cart_changed']);

    // …и когда накладная уже есть, а коробка до понедельника лежит на складе: свежая выгрузка честно её считает
    for (const x of ['confirm', 'pack', 'waybill']) await step(s.id, x);
    expect(await prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ status: 'packed', handedOverAt: null });
    expect(await counts('H-M')).toEqual([1, 1, 0]);
    await sync({ 'H-M': 1, 'H-L': 5 }, new Date());
    expect(await counts('H-M')).toEqual([1, 1, 0]);
    expect((await buy(other, { 'H-M': 1 })).status).toBe(409);

    // …и когда вещь уже уехала, а выгрузка сделана до отгрузки
    await accepted(s.id);
    expect(await counts('H-M')).toEqual([0, 0, 0]);
    await sync({ 'H-M': 1, 'H-L': 5 }, old);
    expect(await counts('H-M')).toEqual([0, 0, 0]);
    expect((await buy(other, { 'H-M': 1 })).status).toBe(409);

    // Выгрузка сделана после отгрузки — это новая вещь
    await sync({ 'H-M': 1, 'H-L': 5 }, new Date());
    expect(await counts('H-M')).toEqual([1, 0, 1]);
    expect((await buy(other, { 'H-M': 1 })).status).toBe(201);
  });

  it('карточка товара: нетронутый остаток не меняется, проданный вариант не удалить', async () => {
    await sync({ 'H-M': 2, 'H-L': 5 });
    const p = await prisma.product.findFirstOrThrow();
    const open = (await sup.agent.get(`/api/supplier/products/${p.id}`)).body;
    const s = await paid({ 'H-M': 1 });
    for (const x of ['confirm', 'pack', 'waybill']) await step(s.id, x);
    await accepted(s.id);
    await paid({ 'H-M': 1 });
    expect(await counts('H-M')).toEqual([1, 1, 0]);

    // Форма открыта до продажи и хранит старые числа: поправили только цену
    const save = (variants: { sku: string; stock: number }[]) =>
      sup.agent.put(`/api/supplier/products/${p.id}`).set('Origin', ORIGIN).send({ ...open, fabric: '', treatment: '', washing: '', description: 'Халат', media: { order: [], mainId: null }, variants });
    const form = open.variants.map((v: { stock: number }) => ({ ...v, price: 3500, stockWas: v.stock }));
    const saved = await save(form);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(await counts('H-M')).toEqual([1, 1, 0]);
    expect((await variant('H-M')).price).toBe(350000);
    expect(saved.body.variants.find((v: { sku: string }) => v.sku === 'H-M')).toMatchObject({ stock: 1, reserved: 1, available: 0 });

    // Вписали новое число — оно включает и проданную вещь, которая ещё на складе
    await save(form.map((v: { sku: string }) => (v.sku === 'H-M' ? { ...v, stock: 4 } : v)));
    expect(await counts('H-M')).toEqual([4, 1, 3]);

    const removed = await save(form.filter((v: { sku: string }) => v.sku !== 'H-M'));
    expect(removed.status).toBe(409);
    expect(removed.body.message).toMatch(/H-M есть в открытых заказах/);
    expect((await save(form.filter((v: { sku: string }) => v.sku !== 'H-L'))).status).toBe(200);
  });

  it('отмена возвращает вещь в продажу один раз; отменённое после отгрузки ждёт возвращения на склад', async () => {
    await sync({ 'H-M': 3 });
    const a = await paid({ 'H-M': 2 });
    expect(await counts('H-M')).toEqual([3, 2, 1]);
    const number = (await prisma.order.findUniqueOrThrow({ where: { id: a.orderId } })).number;
    await Promise.all([1, 2].map(() => buyer.post(`/api/orders/${number}/cancel`).set('Origin', ORIGIN)));
    expect(await counts('H-M')).toEqual([3, 0, 3]);

    const b = await paid({ 'H-M': 2 });
    for (const x of ['confirm', 'pack', 'waybill']) await step(b.id, x);
    await accepted(b.id);
    // Повторный опрос СДЭК вещь второй раз не списывает
    await Promise.all([1, 2, 3].map(() => app.get(ShippingService).sync(b.id)));
    expect(await counts('H-M')).toEqual([1, 0, 1]);
    await prisma.shipment.update({ where: { id: b.id }, data: { status: 'in_transit' } });
    await cancelByAdmin(b.orderId);
    expect(await counts('H-M')).toEqual([1, 0, 1]);

    // Накладная есть, но посылку ещё не сдали: вещь у поставщика, её снова можно продать
    const c = await paid({ 'H-M': 1 });
    for (const x of ['confirm', 'pack', 'waybill']) await step(c.id, x);
    expect(await counts('H-M')).toEqual([1, 1, 0]);
    await cancelNotHandedOver(c.orderId);
    expect(await counts('H-M')).toEqual([1, 0, 1]);

    // Посылку уже сдали, а мы ещё не знаем: поддержка отменяет — сначала спрашиваем СДЭК, и вещь в продажу не возвращается
    const d = await paid({ 'H-M': 1 });
    for (const x of ['confirm', 'pack', 'waybill']) await step(d.id, x);
    const spy = acceptedAt(new Date());
    const { number: late } = await prisma.order.findUniqueOrThrow({ where: { id: d.orderId } });
    const first = await admin.post(`/api/admin/orders/${late}/shipments/1/cancel`).set('Origin', ORIGIN).send({ reason: 'Просьба покупателя' });
    expect([first.status, first.body.message]).toEqual([409, expect.stringMatching(/только что принял/)]);
    expect(await prisma.shipment.findUniqueOrThrow({ where: { id: d.id } })).toMatchObject({ status: 'in_transit' });
    // Знают, что посылка уедет, и всё равно отменяют
    await cancelByAdmin(d.orderId);
    spy.mockRestore();
    expect(await counts('H-M')).toEqual([0, 0, 0]);
    expect(await prisma.shipment.findUniqueOrThrow({ where: { id: d.id } })).toMatchObject({ status: 'cancelled', handedOverAt: expect.any(Date) });
  });

  it('СДЭК отклонил накладную — вещь снова на складе и в резерве', async () => {
    await sync({ 'H-M': 3 });
    const s = await paid({ 'H-M': 1 });
    for (const x of ['confirm', 'pack', 'waybill']) await step(s.id, x);
    const cdek = app.get(DeliveryService).provider;
    const spy = vi.spyOn(cdek, 'getOrder').mockResolvedValue({ trackNo: null, statusCode: 'INVALID', statusName: 'Некорректный заказ', status: null } as never);
    await app.get(ShippingService).sync(s.id);
    spy.mockRestore();
    expect(await counts('H-M')).toEqual([3, 1, 2]);
    expect(await prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ status: 'packed', handedOverAt: null });
    await step(s.id, 'waybill');
    await accepted(s.id);
    expect(await counts('H-M')).toEqual([2, 0, 2]);
  });

  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('о приёмке посылки узнали позже, чем поставщик сообщил остаток уже без неё, — второй раз не вычитаем', async () => {
    await sync({ 'H-M': 3 });
    const s = await paid({ 'H-M': 1 });
    for (const x of ['confirm', 'pack', 'waybill']) await step(s.id, x);
    const at = new Date();
    await pause(5);
    await sync({ 'H-M': 2 }, new Date());
    expect(await counts('H-M')).toEqual([2, 1, 1]);
    const spy = acceptedAt(at);
    await app.get(ShippingService).sync(s.id);
    spy.mockRestore();
    expect(await counts('H-M')).toEqual([2, 0, 2]);
    expect((await prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).handedOverAt).toEqual(at);
  });

  it('заказ отменили, а посылку всё равно сдали: поставщик предупреждён, вещь снята с продажи один раз, поддержка знает', async () => {
    await sync({ 'H-M': 1 });
    const s = await paid({ 'H-M': 1 });
    for (const x of ['confirm', 'pack', 'waybill']) await step(s.id, x);
    // Удалить накладную СДЭК не успел
    const remove = vi.spyOn(app.get(DeliveryService).provider, 'deleteOrder').mockResolvedValue('pending');
    const number = await cancelNotHandedOver(s.orderId);
    expect(await counts('H-M')).toEqual([1, 0, 1]);
    expect(await prisma.notification.count({ where: { title: `Заказ № ${number}-1 отменён — посылку не сдавайте` } })).toBe(1);
    expect((await sup.agent.get(`/api/supplier/orders/${s.id}`)).body.hasWaybill).toBe(false);
    expect((await sup.agent.get(`/api/supplier/orders/${s.id}/documents/waybill`)).status).toBe(400);

    const alert = vi.spyOn(app.get(AlertService), 'send');
    const spy = acceptedAt(new Date());
    await Promise.all([1, 2, 3].map(() => app.get(ShippingService).pollAll()));
    spy.mockRestore();
    expect(await counts('H-M')).toEqual([0, 0, 0]);
    expect(alert.mock.calls.map((c) => c[0])).toEqual([`Отменённый заказ ${number}-1 уехал в СДЭК`]);
    alert.mockRestore();
    remove.mockRestore();
    expect((await prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).status).toBe('cancelled');
  });

  it('прежняя выгрузка не снимает отказ, даже если после неё что-то отгрузили', async () => {
    await sync({ 'H-M': 3 });
    const old = new Date();
    const [a, b] = [await paid({ 'H-M': 1 }), await paid({ 'H-M': 1 })];
    for (const x of ['confirm', 'pack', 'waybill']) await step(a.id, x);
    await accepted(a.id);
    await step(b.id, 'reject', { outOfStock: [b.items[0].id] });
    expect(await counts('H-M')).toEqual([0, 0, 0]);
    const job = await sync({ 'H-M': 3 }, old);
    expect(await counts('H-M')).toEqual([0, 0, 0]);
    expect(job.summary.map((x: { message: string }) => x.message).join()).toMatch(/отказали по этой вещи/);
    await sync({ 'H-M': 4 }, new Date());
    expect(await counts('H-M')).toEqual([4, 0, 4]);
  });

  it('выгрузка старее того, что поставщик уже сообщил по API, в карточке или отказом, остаток не меняет', async () => {
    const night = new Date(Date.now() - 6 * 3600_000);
    await sync({ 'H-M': 3, 'H-L': 3 }, night);
    const key = (await sup.agent.post('/api/supplier/api-keys').set('Origin', ORIGIN).send({ name: '1С' })).body.key as string;
    const put = (items: object[]) => agent(app).put('/api/partner/v1/stock').set('Authorization', `Bearer ${key}`).send({ items }).expect(200);
    await put([{ sku: 'H-M', stock: 1 }, { sku: 'H-L', stock: 3 }]);
    // Фид делают ночью, а читают каждый час. Число по H-L совпало — но оно тоже сообщено позже фида
    const job = await sync({ 'H-M': 3, 'H-L': 8 }, night);
    expect([await counts('H-M'), await counts('H-L')]).toEqual([[1, 0, 1], [3, 0, 3]]);
    expect(job.summary.filter((x: { message: string }) => /сообщили позже, чем сделана эта выгрузка/.test(x.message))).toMatchObject([{ count: 2 }]);
    // Из ночного фида вещь пропала — тоже старая весть
    await sync({ 'H-L': 3 }, night);
    expect(await counts('H-M')).toEqual([1, 0, 1]);
    await sync({ 'H-M': 5, 'H-L': 3 }, new Date());
    expect(await counts('H-M')).toEqual([5, 0, 5]);

    // Отказ: ночной фид с большим числом сделан до него
    const s = await paid({ 'H-M': 1 });
    await step(s.id, 'reject', { outOfStock: s.items.map((i) => i.id) });
    await sync({ 'H-M': 9, 'H-L': 3 }, night);
    expect(await counts('H-M')).toEqual([0, 0, 0]);
    // Дата, застывшая в фиде навсегда, остатки навсегда не останавливает
    await prisma.productVariant.updateMany({ data: { stockAt: new Date(Date.now() - 80 * 3600_000), refusedStock: null } });
    await sync({ 'H-M': 9, 'H-L': 3 }, new Date(Date.now() - 200 * 3600_000));
    expect(await counts('H-M')).toEqual([9, 0, 9]);
  });

  it('файл загрузили, а применили через четыре дня: отказ, остаток из API и отгрузки, что были после загрузки, важнее', async () => {
    await sync({ 'H-S': 8, 'H-M': 8, 'H-L': 9 });
    const head = 'Артикул модели;Название;Бренд;Категория;SKU;Размер;Цвет;Цена;Остаток';
    const csv = [head, ...[['H-S', 8], ['H-M', 8], ['H-L', 9]].map(([sku, n]) => `G1;Халат «Доктор»;Форма;Халаты;${sku};${String(sku).slice(2)};Белый;3000;${n}`)].join('\r\n');
    const file = await sup.agent.post('/api/supplier/import/file').set('Origin', ORIGIN).attach('file', Buffer.from(csv), 'price.csv');
    const [a, b] = [await paid({ 'H-S': 3 }), await paid({ 'H-M': 1 })];
    for (const x of ['confirm', 'pack', 'waybill']) await step(a.id, x);
    await accepted(a.id);
    await step(b.id, 'reject', { outOfStock: b.items.map((i) => i.id) });
    const key = (await sup.agent.post('/api/supplier/api-keys').set('Origin', ORIGIN).send({ name: '1С' })).body.key as string;
    await agent(app).put('/api/partner/v1/stock').set('Authorization', `Bearer ${key}`).send({ items: [{ sku: 'H-L', stock: 2 }] }).expect(200);
    // Прошло четыре дня
    await prisma.$executeRaw`UPDATE product_variants SET "stockAt" = "stockAt" - interval '96 hours'`;
    await prisma.$executeRaw`UPDATE shipments SET "handedOverAt" = "handedOverAt" - interval '96 hours'`;
    await prisma.$executeRaw`UPDATE import_jobs SET "dataAt" = "dataAt" - interval '96 hours', "createdAt" = "createdAt" - interval '96 hours'`;
    await sup.agent.post(`/api/supplier/import/${file.body.id}/apply`).set('Origin', ORIGIN).expect(200);
    expect((await prisma.importJob.findUniqueOrThrow({ where: { id: file.body.id } })).status).toBe('applied');
    expect([await counts('H-S'), await counts('H-M'), await counts('H-L')]).toEqual([[5, 0, 5], [0, 0, 0], [2, 0, 2]]);
  });

  it('отказ помнит последнее присланное число, а не сумму с отгруженным: поставка после него принимается', async () => {
    await sync({ 'H-M': 6 });
    const a = await paid({ 'H-M': 3 });
    for (const x of ['confirm', 'pack', 'waybill']) await step(a.id, x);
    await accepted(a.id);
    // Число совпало с нашим — но поставщик его сообщил
    await sync({ 'H-M': 3 }, new Date());
    const b = await paid({ 'H-M': 1 });
    await step(b.id, 'reject', { outOfStock: b.items.map((i) => i.id) });
    expect((await variant('H-M')).refusedStock).toBe(3);
    await sync({ 'H-M': 5 }, new Date());
    expect(await counts('H-M')).toEqual([5, 0, 5]);

    // Сообщил ноль, пока вещи были в заказах: по одному посылка уехала, по второму отказ. Любое число после нуля — поставка
    const [c, d] = [await paid({ 'H-M': 1 }), await paid({ 'H-M': 1 })];
    await sync({ 'H-M': 0 }, new Date());
    for (const x of ['confirm', 'pack', 'waybill']) await step(c.id, x);
    await accepted(c.id);
    await step(d.id, 'reject', { outOfStock: d.items.map((i) => i.id) });
    expect((await variant('H-M')).refusedStock).toBeNull();
    await sync({ 'H-M': 1 }, new Date());
    expect(await counts('H-M')).toEqual([1, 0, 1]);
  });

  it.each([0, 1])('перед отказом поставщик вписал в карточке %i: учётная система об этом не знает, и её прежнее число не принимаем', async (n) => {
    await sync({ 'H-M': 3 });
    const s = await paid({ 'H-M': 1 });
    const p = await prisma.product.findFirstOrThrow();
    const open = (await sup.agent.get(`/api/supplier/products/${p.id}`)).body;
    await sup.agent.put(`/api/supplier/products/${p.id}`).set('Origin', ORIGIN)
      .send({ ...open, fabric: '', treatment: '', washing: '', description: '', media: { order: [], mainId: null }, variants: [{ ...open.variants[0], stock: n, stockWas: 3 }] }).expect(200);
    await step(s.id, 'reject', { outOfStock: s.items.map((i) => i.id) });
    await sync({ 'H-M': 3 }, new Date());
    expect(await counts('H-M')).toEqual([0, 0, 0]);
    await sync({ 'H-M': 4 }, new Date());
    expect(await counts('H-M')).toEqual([4, 0, 4]);
  });

  it('после отказа поставщик провёл отгрузку, и число уменьшилось: выросло снова — это поставка', async () => {
    await sync({ 'H-M': 3 });
    const [a, b] = [await paid({ 'H-M': 1 }), await paid({ 'H-M': 1 })];
    for (const x of ['confirm', 'pack', 'waybill']) await step(a.id, x);
    await accepted(a.id);
    await step(b.id, 'reject', { outOfStock: b.items.map((i) => i.id) });
    expect((await variant('H-M')).refusedStock).toBe(3);
    await sync({ 'H-M': 2 }, new Date());
    expect([await counts('H-M'), (await variant('H-M')).refusedStock]).toEqual([[0, 0, 0], 2]);
    await sync({ 'H-M': 3 }, new Date());
    expect([await counts('H-M'), (await variant('H-M')).refusedStock]).toEqual([[3, 0, 3], null]);
  });

  it('импорт слил две строки одной вещи, пока заказ отменяли: резерв снимается с новой', async () => {
    await sync({ 'H-M': 3 });
    const s = await paid({ 'H-M': 2 });
    const v = await variant('H-M');
    const stock = app.get(StockService);
    const other = await prisma.product.create({ data: { supplierId: sup.supplierId, title: 'Другой', slug: 'drugoy', brandId: (await prisma.brand.findFirstOrThrow()).id, categoryId: (await prisma.category.findFirstOrThrow({ where: { slug: 'kostyumy' } })).id, gender: 'unisex' } });
    const { id: _id, available: _a, ...copy } = v;
    const twin = await prisma.productVariant.create({ data: { ...copy, productId: other.id, reserved: 0 } });
    await prisma.$transaction((tx) => mergeVariants(tx, v.id, twin.id));
    expect(await counts('H-M')).toEqual([3, 2, 1]);
    // Позиции заказа прочитаны до слияния — в них прежний вариант
    await prisma.$transaction((tx) => stock.release(tx, s.items));
    expect(await counts('H-M')).toEqual([3, 0, 3]);
    await prisma.$transaction((tx) => stock.ship(tx, s.items, new Date(), { released: true }));
    expect(await counts('H-M')).toEqual([1, 0, 1]);
    await prisma.$transaction((tx) => stock.refuse(tx, s.items));
    expect([await counts('H-M'), (await variant('H-M')).refusedStock]).toEqual([[0, 0, 0], 3]);
  });

  it('двадцать одновременных заказов не продают больше, чем есть', async () => {
    await sync({ 'H-M': 3, 'H-L': 3 });
    // Встречный порядок вещей: заказы не должны ждать друг друга вечно
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => buy(i % 2 ? buyer : other, i % 2 ? { 'H-M': 1, 'H-L': 1 } : { 'H-L': 1, 'H-M': 1 })));
    expect(res.map((r) => r.status).filter((x) => x === 201)).toHaveLength(3);
    expect(res.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    expect([await counts('H-M'), await counts('H-L')]).toEqual([[3, 3, 0], [3, 3, 0]]);
  });

  it('заказы, сохранение карточки и синк одновременно не блокируют друг друга', async () => {
    const all = { 'H-S': 50, 'H-M': 50, 'H-L': 50, 'H-XL': 50 };
    await sync(all);
    const p = await prisma.product.findFirstOrThrow();
    const open = (await sup.agent.get(`/api/supplier/products/${p.id}`)).body;
    const byId = [...open.variants].sort((a: { id: string }, b: { id: string }) => (a.id < b.id ? 1 : -1));
    const save = (price: number) =>
      sup.agent.put(`/api/supplier/products/${p.id}`).set('Origin', ORIGIN).send({ ...open, fabric: '', treatment: '', washing: '', description: '', media: { order: [], mainId: null }, variants: byId.map((v: { stock: number }) => ({ ...v, price, stockWas: v.stock })) });
    const cart = { 'H-S': 1, 'H-M': 1, 'H-L': 1, 'H-XL': 1 };
    for (let i = 0; i < 4; i++) {
      // Вариант, которого нет в заказах, из карточки удаляют в тот же миг
      await prisma.productVariant.create({ data: { productId: p.id, sku: `X-${i}`, size: '4XL', colorId: open.variants[0].colorId, price: 1, stock: 1 } });
      const res = await Promise.all([save(3000 + i), buy(buyer, cart), save(3100 + i), buy(other, cart), sync(all)]);
      expect(res.slice(0, 4).map((r) => (r as { status: number }).status).filter((x) => x >= 500)).toEqual([]);
    }
  });

  it('покупатель отменил заказ одновременно с отказом «нет в наличии» — вещь всё равно снята с продажи', async () => {
    await sync({ 'H-M': 5 });
    const s = await paid({ 'H-M': 1 });
    const number = (await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } })).number;
    const [no] = await Promise.all([
      sup.agent.post(`/api/supplier/orders/${s.id}/reject`).set('Origin', ORIGIN).send({ outOfStock: s.items.map((i) => i.id) }),
      buyer.post(`/api/orders/${number}/cancel`).set('Origin', ORIGIN),
    ]);
    // Отказ мог и опоздать совсем — тогда поставщик видит ошибку, а не «готово»
    if (no.status === 200) expect(await counts('H-M')).toEqual([0, 0, 0]);
    else expect([no.status, await counts('H-M')]).toEqual([400, [5, 0, 5]]);
  });

  it('отказ «нет в наличии» снимает вещь с продажи: ни письма подписчикам, ни возврат прежним фидом', async () => {
    await sync({ 'H-M': 1, 'H-L': 1 });
    const s = await paid({ 'H-M': 1, 'H-L': 1 });
    const [m, l] = [await variant('H-M'), await variant('H-L')];
    for (const v of [m, l]) await other.post('/api/restock').set('Origin', ORIGIN).send({ variantId: v.id }).expect(200);
    const letters = () => mails(app).filter((x) => x.to === 'other@example.ru' && /поступ|снова/i.test(x.subject)).map((x) => x.text);
    const before = letters().length;

    const foreign = await sup.agent.post(`/api/supplier/orders/${s.id}/reject`).set('Origin', ORIGIN).send({ outOfStock: [m.id] });
    expect(foreign.status).toBe(400);
    const itemM = s.items.find((i) => i.sku === 'H-M')!;
    const rejected = await step(s.id, 'reject', { outOfStock: [itemM.id] });
    expect(rejected.body).toMatchObject({ status: 'rejected', rejectReason: 'Нет в наличии: Халат «Доктор», M' });
    expect(await counts('H-M')).toEqual([0, 0, 0]);
    // Вторая вещь на складе есть — её можно продать
    expect(await counts('H-L')).toEqual([1, 0, 1]);
    const sent = letters().slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('размер L');

    // Учётная система поставщика ошибки не видит и шлёт прежний остаток
    const job = await sync({ 'H-M': 1, 'H-L': 1 });
    expect(await counts('H-M')).toEqual([0, 0, 0]);
    expect(job.summary.map((x: { message: string }) => x.message).join()).toMatch(/отказали по этой вещи/);
    const key = (await sup.agent.post('/api/supplier/api-keys').set('Origin', ORIGIN).send({ name: '1С' })).body.key as string;
    const put = (stock: number) => agent(app).put('/api/partner/v1/stock').set('Authorization', `Bearer ${key}`).send({ items: [{ sku: 'H-M', stock }] });
    expect((await put(1)).body).toEqual({ received: 1, updated: 0, unchanged: 0, notFound: [], held: ['H-M'] });
    expect(letters()).toHaveLength(before + 1);

    // Обнулили и пополнили — это уже настоящая поставка
    await put(0).expect(200);
    expect((await put(1)).body).toMatchObject({ updated: 1, held: [] });
    expect(await counts('H-M')).toEqual([1, 0, 1]);
    expect(letters()).toHaveLength(before + 2);
  });

  it('после отказа поставщик сам вписывает остаток в карточке — вещь продаётся', async () => {
    await sync({ 'H-M': 2 });
    const s = await paid({ 'H-M': 1 });
    await step(s.id, 'reject', { outOfStock: s.items.map((i) => i.id) });
    expect(await prisma.shipment.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ rejectReason: 'Нет в наличии' });
    const p = await prisma.product.findFirstOrThrow();
    const open = (await sup.agent.get(`/api/supplier/products/${p.id}`)).body;
    expect(open.variants[0]).toMatchObject({ stock: 0, refusedStock: 2 });
    const { colors } = await dictionaries(sup.agent);
    await sup.agent.put(`/api/supplier/products/${p.id}`).set('Origin', ORIGIN)
      .send({ ...open, fabric: '', treatment: '', washing: '', description: '', media: { order: [], mainId: null }, variants: [{ ...open.variants[0], colorId: colors[0].id, stock: 1, stockWas: 0 }] }).expect(200);
    expect(await counts('H-M')).toEqual([1, 0, 1]);
    expect((await variant('H-M')).refusedStock).toBeNull();
  });
});
