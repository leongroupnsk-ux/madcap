import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { MODERATION_PAGE } from '@aesculap/shared';
import { PrismaClient, type Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobsService } from '../src/common/jobs.service';
import { StorageService } from '../src/common/storage.service';
import { ImportService } from '../src/import/import.service';
import { MediaService } from '../src/products/media.service';
import { ModerationQueueService } from '../src/products/moderation-queue.service';
import { ORIGIN, agent, bootApp, fileServer, jpeg, mails, makeUser, type Agent } from './helpers';
import { HOUR, makeShop, type Shop } from './shop';

/** Е2 и Е8: снять с витрины с причиной, разобрать очередь пачкой */
describe('модерация: снятие с витрины и решения пачкой', () => {
  let app: INestApplication;
  let shop: Shop;
  let brandId: string;
  let categoryId: string;
  let colorId: string;

  beforeAll(async () => {
    app = await bootApp();
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    shop = await makeShop(app);
    const p = await shop.prisma.productVariant.findUniqueOrThrow({ where: { id: shop.va }, include: { product: true } });
    ({ brandId, categoryId } = p.product);
    colorId = p.colorId;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const post = (who: Agent, path: string, body: object = {}) => who.post(`/api${path}`).set('Origin', ORIGIN).send(body);
  const staff = async (role: 'moderator' | 'editor' | 'support' | 'stylist') => {
    const a = await makeUser(app, `${role}@example.ru`, 'admin');
    await shop.prisma.user.update({ where: { email: `${role}@example.ru` }, data: { staffRole: role } });
    return a;
  };
  const product = (id: string) => shop.prisma.product.findUniqueOrThrow({ where: { id }, include: { media: { orderBy: { position: 'asc' } }, variants: true, revisions: true, specialties: true } });
  const productOf = async (variantId: string) => product((await shop.prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } })).productId);
  const photos = (n: number, approved = false) => ({ create: Array.from({ length: n }, (_, i) => ({ type: 'photo' as const, storageKey: `public/products/test/${randomUUID()}.webp`, position: i, isMain: i === 0, approved })) });

  /** Карточка, готовая к проверке; over — что в ней не так */
  let sku = 0;
  const card = async (supplierId: string, over: Partial<Prisma.ProductUncheckedCreateInput> & { photos?: number; stock?: number } = {}) => {
    const { photos: n = 3, stock = 5, ...rest } = over;
    sku++;
    return shop.prisma.product.create({
      data: {
        supplierId, brandId, categoryId, title: `Товар ${sku}`, slug: `card-${randomUUID()}`, description: 'Описание товара', fabric: '65% ПЭ', moderationStatus: 'pending', submittedAt: new Date(),
        media: photos(n), variants: { create: { sku: `SKU-${sku}`, size: 'M', colorId, price: 300000, stock } }, ...rest,
      },
    });
  };
  const list = async (query = '', who = shop.admin) => (await who.get(`/api/admin/moderation${query}`).expect(200)).body;
  const items = async (ids: string[]) => {
    const found = new Map<string, string>((await list()).items.map((i: { id: string; version: string }) => [i.id, i.version]));
    return ids.map((id) => ({ id, version: found.get(id) ?? '0' }));
  };
  const batch = async (body: { kind?: string; decision: string; items: object[]; reason?: string }, who = shop.admin) => (await post(who, '/admin/moderation/batch', { kind: 'product', ...body }).expect(200)).body;
  const takedown = async (ids: string[], reason = 'Фото с водяными знаками', who = shop.admin) => (await post(who, '/admin/moderation/products/takedown', { ids, reason }).expect(200)).body;
  /** Полная форма товара, как её отправляет кабинет */
  const form = async (id: string, over: object = {}) => {
    const p = (await shop.supA.agent.get(`/api/supplier/products/${id}`).expect(200)).body;
    return { ...p, variants: p.variants.map((v: object) => ({ ...v, weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 40 })), media: { order: p.media.map((m: { id: string }) => m.id), mainId: p.media[0]?.id ?? null }, ...over };
  };
  const save = async (id: string, over: object = {}) => {
    const body = await form(id, over);
    return shop.supA.agent.put(`/api/supplier/products/${id}`).set('Origin', ORIGIN).send(body);
  };
  const audit = (action: string) => shop.prisma.auditLog.findMany({ where: { action }, orderBy: { at: 'asc' } });

  describe('снять с витрины', () => {
    it('товар недоступен покупателю, поставщик знает причину, в журнале — запись', async () => {
      const p = await productOf(shop.va);
      const anon = () => agent(app);
      process.env.CATALOG_CACHE = 'on';
      try {
        expect((await anon().get('/api/catalog/products')).body.total).toBe(2);
        await shop.buyer.put(`/api/me/favorites/${p.id}`).set('Origin', ORIGIN).expect(200);
        const from = mails(app).length;

        expect(await takedown([p.id])).toEqual({ done: 1, skipped: [] });

        expect((await anon().get(`/api/catalog/products/${p.slug}`)).status).toBe(404);
        expect((await anon().get('/api/catalog/products')).body).toMatchObject({ total: 1, items: [{ title: 'Халат' }] });
        expect((await anon().get(`/api/catalog/products?q=${encodeURIComponent('костюм')}`)).body.items.map((i: { id: string }) => i.id)).not.toContain(p.id);
        for (const path of ['home', 'sitemap', `suggest?q=${encodeURIComponent('костюм')}`]) expect(JSON.stringify((await anon().get(`/api/catalog/${path}`).expect(200)).body)).not.toContain(p.slug);
        expect((await post(anon(), '/cart/check', { lines: [{ variantId: shop.va, qty: 1 }] })).body.items[0]).toMatchObject({ available: false });
        const order = await post(shop.buyer, '/orders', { lines: [{ variantId: shop.va, qty: 1 }], recipient: { name: 'Елена Смирнова', phone: '+7 (999) 123-45-67', email: 'buyer@example.ru' }, delivery: { [shop.supA.supplierId]: shop.pvz } });
        expect(order.status).toBe(409);
        // В избранном товар остаётся с пометкой: счётчик в шапке совпадает со списком, и его можно убрать
        const fav = (await shop.buyer.get('/api/me/favorites')).body;
        expect([fav.ids, fav.items]).toMatchObject([[p.id], [{ id: p.id, available: false }]]);

        const bell = (await shop.supA.agent.get('/api/supplier/notifications')).body.items[0];
        expect(bell).toMatchObject({ title: 'Товар «Костюм» снят с витрины', body: expect.stringContaining('Причина: Фото с водяными знаками'), link: `/supplier/products/${p.id}` });
        expect(bell.body).not.toContain('Открытые заказы');
        expect(shop.mailsTo('a@sup.ru', from)).toMatchObject([{ subject: 'Товар «Костюм» снят с витрины', text: expect.stringContaining('Фото с водяными знаками') }]);
        expect(await audit('moderation.product.takedown')).toMatchObject([{ entity: 'product', entityId: p.id, data: { reason: 'Фото с водяными знаками', from: 'published' } }]);
      } finally {
        process.env.CATALOG_CACHE = 'off';
      }
      const row = (await shop.supA.agent.get('/api/supplier/products?status=rejected')).body.items[0];
      expect(row).toMatchObject({ id: p.id, takenDown: true, rejectReason: 'Фото с водяными знаками' });
      expect((await shop.supA.agent.get(`/api/supplier/products/${p.id}`)).body).toMatchObject({ takenDown: true, moderationStatus: 'rejected', rejectReason: 'Фото с водяными знаками' });
    });

    it('причина обязательна; снимают модератор и редактор, поддержка и стилист — нет; не с витрины — пропускаем', async () => {
      const a = await productOf(shop.va);
      const b = await productOf(shop.vb);
      for (const reason of [undefined, '', 'ой']) expect((await post(shop.admin, '/admin/moderation/products/takedown', { ids: [a.id], reason })).status).toBe(400);
      for (const role of ['support', 'stylist'] as const) {
        const who = await staff(role);
        expect((await post(who, '/admin/moderation/products/takedown', { ids: [a.id], reason: 'Причина' })).status).toBe(403);
        expect((await post(who, '/admin/moderation/batch', { kind: 'product', decision: 'approve', items: [{ id: a.id, version: '1' }] })).status).toBe(403);
        expect((await post(who, '/admin/moderation/products/open-shipments', { ids: [a.id] })).status).toBe(403);
      }
      expect((await post(shop.supA.agent, '/admin/moderation/products/takedown', { ids: [a.id], reason: 'Причина' })).status).toBe(403);
      expect((await product(a.id)).moderationStatus).toBe('published');

      expect((await takedown([a.id], 'Причина', await staff('moderator'))).done).toBe(1);
      expect((await takedown([b.id], 'Причина', await staff('editor'))).done).toBe(1);
      const draft = await card(shop.supA.supplierId, { moderationStatus: 'draft' });
      const pending = await card(shop.supA.supplierId);
      const unknown = randomUUID();
      expect(await takedown([draft.id, pending.id, a.id, unknown])).toEqual({
        done: 0,
        skipped: [
          { id: draft.id, title: draft.title, reason: 'Товара нет на витрине' },
          { id: pending.id, title: pending.title, reason: 'Товара нет на витрине' },
          { id: a.id, title: 'Костюм', reason: 'Товар уже снят с витрины' },
          { id: unknown, title: 'Товар не найден', reason: 'Товар не найден' },
        ],
      });
      expect((await product(a.id)).rejectReason).toBe('Причина');
    });

    it('снятый самим поставщиком: после решения модератора «Вернуть на витрину» не работает', async () => {
      const p = await productOf(shop.va);
      await post(shop.supA.agent, `/supplier/products/${p.id}/hide`).expect(200);
      expect((await takedown([p.id])).done).toBe(1);
      const res = await post(shop.supA.agent, `/supplier/products/${p.id}/unhide`);
      expect([res.status, res.body.message]).toEqual([400, expect.stringContaining('снял модератор')]);
      expect((await post(shop.supB.agent, `/supplier/products/${p.id}/unhide`)).status).toBe(404);
      expect((await product(p.id)).moderationStatus).toBe('rejected');
    });

    it('одновременно с «Вернуть на витрину»: снятие не отменяется, чья бы запись ни прошла первой', async () => {
      const p = await productOf(shop.va);
      for (let i = 0; i < 12; i++) {
        await shop.prisma.product.update({ where: { id: p.id }, data: { moderationStatus: 'hidden', rejectReason: null } });
        const [down] = await Promise.all([takedown([p.id]), post(shop.supA.agent, `/supplier/products/${p.id}/unhide`), post(shop.supA.agent, '/supplier/products/bulk-hide', { ids: [p.id] })]);
        expect(down.done).toBe(1);
        expect((await product(p.id)).moderationStatus).toBe('rejected');
      }
    });

    it('правка ждала модератора: ложится в карточку, очередь и дашборд её не показывают, поставщик видит свой текст', async () => {
      const p = await productOf(shop.va);
      const fresh = await shop.prisma.brand.create({ data: { name: 'Новый бренд', slug: 'new-brand' } });
      await shop.prisma.productMedia.createMany({ data: Array.from({ length: 3 }, (_, i) => ({ productId: p.id, type: 'photo' as const, storageKey: `public/products/test/${randomUUID()}.webp`, position: i, isMain: i === 0, approved: i < 2 })) });
      const media = (await product(p.id)).media.map((m) => m.id);
      await save(p.id, { title: 'Костюм новый', description: 'Новое описание', brandId: fresh.id, media: { order: [media[2], media[0]], mainId: media[2] } }).then((r) => expect(r.status, JSON.stringify(r.body)).toBe(200));
      expect((await list('?tab=revisions')).counts.revisions).toBe(1);
      expect((await shop.admin.get('/api/admin/dashboard?refresh=1')).body.queues.moderationProducts).toBe(1);

      expect((await takedown([p.id])).done).toBe(1);
      const after = await product(p.id);
      expect(after).toMatchObject({ title: 'Костюм новый', description: 'Новое описание', brandId: fresh.id, moderationStatus: 'rejected', revisions: [] });
      // Убранное поставщиком фото удалено, новое — по-прежнему не проверено
      expect(after.media.map((m) => [m.id, m.isMain, m.approved])).toEqual([[media[2], true, false], [media[0], false, true]]);
      expect((await list('?tab=revisions')).counts.revisions).toBe(0);
      expect((await shop.admin.get('/api/admin/dashboard?refresh=1')).body.queues.moderationProducts).toBe(0);
      expect((await shop.supA.agent.get(`/api/supplier/products/${p.id}`)).body).toMatchObject({ title: 'Костюм новый', revision: null });

      // Правка успела записаться сразу после снятия: в очередь она не попадает, а сохранение и отправка поставщика важнее
      const orphan = { ...(await form(p.id)), title: 'Опоздавшая правка', specialtyIds: [], media: { order: [media[0]], mainId: media[0], removed: [] } };
      await shop.prisma.productRevision.create({ data: { productId: p.id, data: orphan } });
      expect((await list('?tab=revisions')).items).toEqual([]);
      expect((await shop.supA.agent.get('/api/supplier/products?status=revision')).body.total).toBe(0);
      expect((await shop.supA.agent.get('/api/supplier/products/summary')).body.onModeration).toBe(0);
      expect((await shop.supA.agent.get(`/api/supplier/products/${p.id}`)).body.title).toBe('Костюм новый');
      expect((await save(p.id, { title: 'Костюм исправленный' })).body).toMatchObject({ title: 'Костюм исправленный', revision: null, takenDown: true });
      expect((await product(p.id)).revisions).toEqual([]);
    });

    it('бренд из правки удалили: снять с витрины всё равно можно, остаётся прежний бренд', async () => {
      const p = await productOf(shop.va);
      const gone = await shop.prisma.brand.create({ data: { name: 'Временный', slug: 'temp' } });
      await save(p.id, { title: 'Костюм новый', brandId: gone.id });
      await shop.prisma.brand.delete({ where: { id: gone.id } });
      const rev = (await list('?tab=revisions')).items[0];
      expect(rev.changes).toContainEqual({ field: 'Бренд', before: 'МедТекс', after: 'больше нет в справочнике' });
      const res = await post(shop.admin, `/admin/moderation/revisions/${rev.id}/approve`);
      expect([res.status, res.body.message]).toEqual([400, expect.stringMatching(/Бренда из правки больше нет/)]);
      expect((await takedown([p.id])).done).toBe(1);
      expect(await product(p.id)).toMatchObject({ title: 'Костюм новый', brandId, moderationStatus: 'rejected' });
    });

    it('исправил и отправил снова: модератор видит, за что снимали; после одобрения товар возвращается с прежней датой', async () => {
      const p = await productOf(shop.va);
      await shop.prisma.productMedia.createMany({ data: Array.from({ length: 3 }, (_, i) => ({ productId: p.id, type: 'photo' as const, storageKey: `public/products/test/${randomUUID()}.webp`, position: i, isMain: i === 0, approved: true })) });
      await takedown([p.id], 'Фото не соответствует товару');
      await save(p.id, { description: 'Исправленное описание' }).then((r) => expect(r.status).toBe(200));
      await post(shop.supA.agent, `/supplier/products/${p.id}/submit`).expect(200);
      expect((await list()).items[0]).toMatchObject({ id: p.id, missing: [], past: { takedown: true, reason: 'Фото не соответствует товару' } });
      expect((await shop.admin.get(`/api/admin/moderation/products/${p.id}`)).body).toMatchObject({ status: 'pending', past: { takedown: true, reason: 'Фото не соответствует товару' } });
      await post(shop.admin, `/admin/moderation/products/${p.id}/approve`).expect(204);
      expect(await product(p.id)).toMatchObject({ moderationStatus: 'published', publishedAt: p.publishedAt, rejectReason: null });
      expect((await agent(app).get(`/api/catalog/products/${p.slug}`)).status).toBe(200);
      expect((await shop.supA.agent.get('/api/supplier/notifications')).body.items[0]).toMatchObject({ title: 'Товар «Костюм» опубликован', body: 'Товар прошёл модерацию и появился на витрине.' });
    });

    it('открытые заказы исполняются: окно и письмо говорят, сколько их; неоплаченный можно оплатить', async () => {
      const o = await shop.paid({ both: true });
      const a = await productOf(shop.va);
      const b = await productOf(shop.vb);
      const unpaid = (await post(shop.buyer, '/orders', { lines: [{ variantId: shop.va, qty: 1 }], recipient: { name: 'Елена Смирнова', phone: '+7 (999) 123-45-67', email: 'buyer@example.ru' }, delivery: { [shop.supA.supplierId]: shop.pvz } }).expect(201)).body;
      expect((await post(shop.admin, '/admin/moderation/products/open-shipments', { ids: [a.id] }).expect(200)).body).toEqual({ count: 1 });
      expect((await post(shop.admin, '/admin/moderation/products/open-shipments', { ids: [a.id, b.id] })).body).toEqual({ count: 2 });

      expect((await takedown([a.id, b.id])).done).toBe(2);
      for (const s of [shop.supA, shop.supB]) expect((await s.agent.get('/api/supplier/notifications')).body.items[0].body).toContain('Открытые заказы не отменяются (отправлений: 1)');
      await shop.step(o.id, 'confirm', 'pack', 'waybill');
      expect(await shop.load(o.id)).toMatchObject({ status: 'packed', items: [{ title: 'Костюм', qty: 2 }] });
      await post(agent(app), `/payments/test/${unpaid.confirmationUrl.split('/pay/test/')[1]}`, { result: 'card' }).expect(200);
      expect((await shop.prisma.order.findUniqueOrThrow({ where: { number: unpaid.number } })).status).toBe('paid');
      expect((await shop.prisma.productVariant.findUniqueOrThrow({ where: { id: shop.va } })).reserved).toBe(3);
    });
  });

  it('фид, файл и API поставщика снятый товар не возвращают, даже если сначала его сняли мы сами', async () => {
    let feed = '';
    const photo = async () => ({ type: 'image/jpeg', body: await jpeg(1) });
    const server = await fileServer({ '/feed.xml': async () => ({ type: 'application/xml', body: feed }), '/1.jpg': photo, '/2.jpg': photo, '/3.jpg': photo });
    try {
      const offer = (model: string, name: string, price: number, count: number) =>
        `<offer id="${model}-M" group_id="${model}"><name>${name}</name><vendor>Форма</vendor><price>${price}</price><categoryId>1</categoryId><param name="Размер">M</param><param name="Цвет">Белый</param><count>${count}</count><weight>0.5</weight><dimensions>30/25/5</dimensions>${[1, 2, 3].map((n) => `<picture>${server.base}/${n}.jpg?${model}</picture>`).join('')}</offer>`;
      const sync = async (...offers: string[]) => {
        feed = `<?xml version="1.0"?><yml_catalog><shop><categories><category id="1">Халаты</category></categories><offers>${offers.join('')}</offers></shop></yml_catalog>`;
        const has = (await shop.prisma.supplier.findUniqueOrThrow({ where: { id: shop.supA.supplierId } })).ymlFeedUrl;
        const r = has ? await app.get(ImportService).syncFeed(shop.supA.supplierId) : (await shop.supA.agent.put('/api/supplier/import/feed').set('Origin', ORIGIN).send({ url: `${server.base}/feed.xml` })).body;
        expect((await shop.supA.agent.get(`/api/supplier/import/${r.id}`)).body).toMatchObject({ status: 'applied', errorRows: 0 });
      };
      await shop.prisma.product.updateMany({ where: { supplierId: shop.supA.supplierId }, data: { externalId: 'OLD' } });
      await sync(offer('F1', 'Халат один', 3000, 5), offer('F2', 'Халат два', 3000, 5));
      const [f1, f2] = await shop.prisma.product.findMany({ where: { externalId: { in: ['F1', 'F2'] } }, orderBy: { externalId: 'asc' } });
      await shop.prisma.product.updateMany({ where: { id: { in: [f1!.id, f2!.id] } }, data: { moderationStatus: 'published', publishedAt: new Date() } });
      // Вторая карточка опустела, и мы сняли её сами: вернутся вещи — фид вернул бы и её
      await shop.prisma.productVariant.deleteMany({ where: { productId: f2!.id } });
      await shop.prisma.product.update({ where: { id: f2!.id }, data: { moderationStatus: 'hidden', autoHidden: true } });
      expect((await takedown([f1!.id, f2!.id])).done).toBe(2);

      await sync(offer('F1', 'Халат первый', 3500, 7), offer('F2', 'Халат второй', 3600, 8));
      for (const [id, title, price, stock] of [[f1!.id, 'Халат первый', 350000, 7], [f2!.id, 'Халат второй', 360000, 8]] as const) {
        expect(await product(id)).toMatchObject({ title, moderationStatus: 'rejected', autoHidden: false, rejectReason: 'Фото с водяными знаками', revisions: [], variants: [{ price, stock }] });
      }

      const { key } = (await post(shop.supA.agent, '/supplier/api-keys', { name: 'склад' }).expect(201)).body;
      for (const [path, item] of [['stock', { stock: 9 }], ['prices', { price: 3700 }]] as const) {
        await agent(app).put(`/api/partner/v1/${path}`).set('Authorization', `Bearer ${key}`).send({ items: [{ sku: 'F1-M', ...item }] }).expect(200);
      }
      expect(await product(f1!.id)).toMatchObject({ moderationStatus: 'rejected', variants: [{ price: 370000, stock: 9 }] });
      expect((await agent(app).get(`/api/catalog/products/${f1!.slug}`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  describe('статьи и подборки', () => {
    const article = (supplierId: string | null, over: object = {}) =>
      shop.prisma.article.create({ data: { supplierId, title: 'Как выбрать форму', slug: `st-${randomUUID()}`, body: `<p>${'Текст '.repeat(60)}</p>`, coverKey: 'public/content/x.webp', status: 'published', publishedAt: new Date(), ...over } });

    it('снять статью поставщика: её нет в журнале, поставщик видит причину, снова — через модерацию', async () => {
      const a = await article(shop.supA.supplierId);
      const from = mails(app).length;
      expect((await post(await staff('support'), `/admin/content/article/${a.id}/takedown`, { reason: 'Реклама лекарств' })).status).toBe(403);
      expect((await post(shop.admin, `/admin/content/article/${a.id}/takedown`, { reason: '' })).status).toBe(400);
      expect((await shop.admin.get(`/api/admin/content?status=published&q=${encodeURIComponent(`http://localhost:4000/journal/${a.slug}`)}`)).body).toMatchObject({ counts: { pending: 0, published: 1 }, total: 1, items: [{ id: a.id }] });
      await post(await staff('moderator'), `/admin/content/article/${a.id}/takedown`, { reason: 'Реклама лекарств' }).expect(204);
      expect((await post(shop.admin, `/admin/content/article/${a.id}/takedown`, { reason: 'Ещё раз' })).status).toBe(400);

      expect((await agent(app).get('/api/journal')).body).toEqual([]);
      expect((await agent(app).get(`/api/journal/articles/${a.slug}`)).status).toBe(404);
      expect(shop.mailsTo('a@sup.ru', from)).toMatchObject([{ subject: '«Как выбрать форму» снято с публикации', text: expect.stringContaining('Реклама лекарств') }]);
      expect((await shop.supA.agent.get('/api/supplier/content')).body).toMatchObject([{ id: a.id, status: 'rejected', takenDown: true, rejectReason: 'Реклама лекарств' }]);
      expect(await audit('moderation.article.takedown')).toMatchObject([{ entityId: a.id, data: { reason: 'Реклама лекарств' } }]);

      await post(shop.supA.agent, `/supplier/content/articles/${a.id}/submit`).expect(204);
      expect((await shop.admin.get(`/api/admin/content/article/${a.id}`)).body).toMatchObject({ status: 'pending', editorial: false, past: { takedown: true, reason: 'Реклама лекарств' } });
      // Отказ — это уже не «снято с публикации»
      await post(shop.admin, `/admin/content/article/${a.id}/reject`, { reason: 'Всё ещё реклама' }).expect(204);
      expect((await shop.supA.agent.get(`/api/supplier/content/articles/${a.id}`)).body).toMatchObject({ status: 'rejected', takenDown: false, rejectReason: 'Всё ещё реклама' });
    });

    it('подборка и материал редакции: модератор снимает, редактор видит причину и публикует снова', async () => {
      const c = await shop.prisma.collection.create({ data: { supplierId: shop.supA.supplierId, title: 'Подборка', slug: 'podborka-1', status: 'published', publishedAt: new Date() } });
      await post(shop.admin, `/admin/content/collection/${c.id}/takedown`, { reason: 'Чужие фото' }).expect(204);
      expect((await agent(app).get('/api/journal/collections/podborka-1')).status).toBe(404);

      const a = await article(null);
      const before = (await shop.prisma.notification.count());
      await post(await staff('moderator'), `/admin/content/article/${a.id}/takedown`, { reason: 'Ошибка в тексте' }).expect(204);
      expect(await shop.prisma.notification.count()).toBe(before);
      const editor = await staff('editor');
      expect((await editor.get('/api/admin/editorial')).body).toMatchObject([{ id: a.id, status: 'rejected', takenDown: true, rejectReason: 'Ошибка в тексте' }]);
      // Страница редактора была открыта до снятия: «Снять с публикации» не стирает причину
      expect((await post(editor, `/admin/editorial/article/${a.id}/unpublish`)).status).toBe(400);
      expect((await editor.get(`/api/admin/editorial/articles/${a.id}`)).body).toMatchObject({ status: 'rejected', rejectReason: 'Ошибка в тексте' });
      expect((await post(editor, `/admin/editorial/article/${a.id}/publish`).expect(200)).body).toMatchObject({ status: 'published', rejectReason: null });
    });

    it('статья редакции со снятым товаром сохраняется; новый неопубликованный товар к ней не привязать', async () => {
      const p = await productOf(shop.va);
      const a = await article(null, { products: { create: { productId: p.id } } });
      await takedown([p.id]);
      const other = await card(shop.supA.supplierId);
      const put = (productIds: string[]) => shop.admin.put(`/api/admin/editorial/articles/${a.id}`).set('Origin', ORIGIN).send({ title: a.title, lead: '', coverKey: a.coverKey, body: a.body, productIds });
      expect((await put([p.id])).status).toBe(200);
      expect((await shop.admin.get(`/api/admin/editorial/articles/${a.id}`)).body.products).toEqual([{ id: p.id, title: 'Костюм', moderationStatus: 'rejected' }]);
      expect((await put([p.id, other.id])).status).toBe(400);
      expect((await put([])).body.productIds).toEqual([]);
      // Убрали — второй раз уже не привяжешь
      expect((await put([p.id])).status).toBe(400);
    });
  });

  describe('пачкой', () => {
    it('300 товаров одного поставщика: три запроса, у каждого товара запись в журнале, поставщику — три уведомления', async () => {
      const brand = await shop.prisma.brand.create({ data: { name: 'Массовый', slug: 'mass' } });
      const ids = Array.from({ length: 300 }, () => randomUUID());
      const start = Date.now() - 48 * HOUR;
      await shop.prisma.product.createMany({ data: ids.map((id, i) => ({ id, supplierId: shop.supA.supplierId, brandId: brand.id, categoryId, title: `Массовый ${i}`, slug: `mass-${i}`, description: 'Описание', moderationStatus: 'pending' as const, submittedAt: new Date(start + i * 1000) })) });
      await shop.prisma.productVariant.createMany({ data: ids.map((productId, i) => ({ productId, sku: `MASS-${i}`, size: 'M', colorId, price: 100000, stock: 1 })) });
      await shop.prisma.productMedia.createMany({ data: ids.flatMap((productId) => [0, 1, 2].map((position) => ({ productId, type: 'photo' as const, storageKey: `public/products/${productId}/${position}.webp`, position, isMain: !position }))) });
      const foreign = await card(shop.supB.supplierId);
      const from = mails(app).length;

      const seen = await list(`?supplierId=${shop.supA.supplierId}&wait=24&page=3`);
      expect(seen).toMatchObject({ counts: { new: 301 }, total: 300, page: 3, pages: 3 });
      expect(seen.suppliers).toEqual([{ id: shop.supA.supplierId, name: 'ООО a@sup.ru', count: 300 }, { id: shop.supB.supplierId, name: 'ООО b@sup.ru', count: 1 }]);
      for (let i = 0; i < 3; i++) {
        const page = await list(`?supplierId=${shop.supA.supplierId}`);
        expect(page.items).toHaveLength(MODERATION_PAGE);
        // Сначала давние
        expect(page.items[0].id).toBe(ids[i * MODERATION_PAGE]);
        const at = Date.now();
        expect(await batch({ decision: 'approve', items: page.items.map((x: { id: string; version: string }) => ({ id: x.id, version: x.version })) })).toEqual({ done: MODERATION_PAGE, skipped: [] });
        // Ответ приходит задолго до обрыва соединения: прокси ждёт минуту
        expect(Date.now() - at).toBeLessThan(20_000);
      }
      expect(await shop.prisma.product.count({ where: { id: { in: ids }, moderationStatus: 'published', publishedAt: { not: null } } })).toBe(300);
      expect(await shop.prisma.productMedia.count({ where: { productId: { in: ids }, approved: false } })).toBe(0);
      expect(new Set((await audit('moderation.product.approve')).map((r) => r.entityId)).size).toBe(300);
      expect((await shop.notices()).filter((t) => t === 'Опубликовано товаров: 100')).toHaveLength(3);
      expect(shop.mailsTo('a@sup.ru', from).map((m) => m.subject)).toEqual(Array(3).fill('Опубликовано товаров: 100'));
      expect((await product(foreign.id)).moderationStatus).toBe('pending');
      // Сроки модерации на дашборде считают каждое решение
      expect((await shop.admin.get('/api/admin/dashboard?refresh=1')).body.moderation.rows.find((r: { kind: string }) => r.kind === 'product').decided).toBe(300);
    });

    it('неполные, изменённые, уже решённые и чужие номера пропускаются с причиной, остальные опубликованы', async () => {
      const sup = shop.supA.supplierId;
      const good = [await card(sup), await card(sup)];
      const few = await card(sup, { photos: 1 });
      const mute = await card(sup, { description: ' ' });
      const empty = await card(sup, { variants: undefined, photos: 2 });
      const edited = await card(sup);
      const rephoto = await card(sup);
      const decided = await card(sup);
      const unknown = randomUUID();
      const chosen = await items([...good, few, mute, empty, edited, rephoto, decided].map((p) => p.id).concat(unknown));
      // Пока модератор смотрел список
      expect((await save(edited.id, { title: 'Совсем другой товар' })).status).toBe(200);
      await shop.prisma.productMedia.create({ data: { productId: rephoto.id, type: 'photo', storageKey: 'public/products/test/new.webp', position: 9 } });
      await post(shop.admin, `/admin/moderation/products/${decided.id}/reject`, { reason: 'Неверная категория' }).expect(204);

      const res = await batch({ decision: 'approve', items: chosen });
      expect(res.done).toBe(2);
      expect(res.skipped.map((s: { id: string; reason: string }) => [s.id, s.reason])).toEqual([
        [few.id, 'Фото: 1 из 3'],
        [mute.id, 'Нет описания'],
        [empty.id, 'Фото: 2 из 3, Нет вариантов'],
        [edited.id, 'Карточка изменилась — посмотрите ещё раз'],
        [rephoto.id, 'Карточка изменилась — посмотрите ещё раз'],
        [decided.id, 'Товар не ждёт модерации — возможно, его уже рассмотрели'],
        [unknown, 'Товар не найден'],
      ]);
      for (const p of good) expect((await product(p.id)).moderationStatus).toBe('published');
      expect((await product(decided.id)).moderationStatus).toBe('rejected');
      // Из карточки неполный товар опубликовать можно: модератор видит предупреждение, но решает сам
      expect((await shop.admin.get(`/api/admin/moderation/products/${few.id}`)).body.missing).toEqual(['Фото: 1 из 3']);
      await post(shop.admin, `/admin/moderation/products/${few.id}/approve`).expect(204);
      // …но не то, чего он не видел
      const old = (await shop.admin.get(`/api/admin/moderation/products/${edited.id}`)).body.version;
      await save(edited.id, { title: 'Третий вариант' });
      expect((await post(shop.admin, `/admin/moderation/products/${edited.id}/approve`, { version: old })).status).toBe(409);
      expect((await product(edited.id)).moderationStatus).toBe('pending');
    });

    it('проверка запроса: пусто, больше ста, отказ без причины, товар без версии', async () => {
      const p = await card(shop.supA.supplierId);
      const one = { id: p.id, version: '1' };
      for (const body of [
        { kind: 'product', decision: 'approve', items: [] },
        { kind: 'product', decision: 'approve', items: Array.from({ length: 101 }, () => ({ id: randomUUID(), version: '1' })) },
        { kind: 'product', decision: 'reject', items: [one] },
        { kind: 'product', decision: 'approve', items: [{ id: p.id }] },
      ]) expect((await post(shop.admin, '/admin/moderation/batch', body)).status).toBe(400);
      expect((await shop.admin.get('/api/admin/moderation?supplierId=1')).status).toBe(400);
      expect((await product(p.id)).moderationStatus).toBe('pending');
    });

    it('фото ещё скачиваются из фида: пропускаем, а когда пришли — публикуем вместе с ними', async () => {
      const p = await card(shop.supA.supplierId, { source: 'yml' });
      const jobs = vi.spyOn(app.get(JobsService), 'unfinished').mockResolvedValue([{ productId: p.id }]);
      expect((await list()).items[0].missing).toEqual(['Фото ещё загружаются']);
      expect((await batch({ decision: 'approve', items: await items([p.id]) })).skipped[0].reason).toBe('Фото ещё загружаются');
      await shop.prisma.productMedia.create({ data: { productId: p.id, type: 'photo', storageKey: 'public/products/test/late.webp', position: 3 } });
      jobs.mockResolvedValue([]);
      expect((await batch({ decision: 'approve', items: await items([p.id]) })).done).toBe(1);
      expect((await product(p.id)).media.map((m) => m.approved)).toEqual([true, true, true, true]);
    });

    it('товары нескольких поставщиков: каждому — своё число; кто отключил «Итоги модерации», видит только колокольчик', async () => {
      const own = [await card(shop.supA.supplierId), await card(shop.supA.supplierId), await card(shop.supB.supplierId)];
      await shop.supB.agent.put('/api/supplier/notifications/settings').set('Origin', ORIGIN).send({ email: true, mutedEvents: ['moderation'] }).expect(200);
      const from = mails(app).length;
      expect(await batch({ decision: 'reject', items: await items(own.map((p) => p.id)), reason: 'Неверная категория' })).toEqual({ done: 3, skipped: [] });
      const note = (s: Shop['supA']) => s.agent.get('/api/supplier/notifications').then((r) => r.body.items[0]);
      expect(await note(shop.supA)).toMatchObject({ title: 'Не прошли модерацию: 2 товара', link: '/supplier/products?status=rejected', body: expect.stringContaining(`«${own[0]!.title}»`) });
      expect(await note(shop.supB)).toMatchObject({ title: `Товар «${own[2]!.title}» не прошёл модерацию` });
      expect([shop.mailsTo('a@sup.ru', from).length, shop.mailsTo('b@sup.ru', from).length]).toEqual([1, 0]);
      // Отказ — не снятие с витрины: товар на ней ещё не был
      expect((await shop.supA.agent.get('/api/supplier/products?status=rejected')).body.items).toMatchObject([{ takenDown: false, rejectReason: 'Неверная категория' }, { takenDown: false }]);
    });

    it('два модератора решают одно и то же: каждый товар решён один раз, второго уведомления нет', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push((await card(shop.supA.supplierId)).id);
      const chosen = await items(ids);
      const moderator = await staff('moderator');
      const before = (await shop.notices()).length;
      const both = await Promise.all(chosen.flatMap((item) => [batch({ decision: 'approve', items: [item] }), batch({ decision: 'reject', items: [item], reason: 'Неверная категория' }, moderator)]));
      for (let i = 0; i < both.length; i += 2) {
        const [yes, no] = [both[i], both[i + 1]];
        expect([yes.done + no.done, [...yes.skipped, ...no.skipped].map((s) => s.reason)]).toEqual([1, ['Товар не ждёт модерации — возможно, его уже рассмотрели']]);
        expect((await product(chosen[i / 2]!.id)).moderationStatus).toBe(yes.done ? 'published' : 'rejected');
      }
      expect(await shop.prisma.auditLog.count({ where: { action: { in: ['moderation.product.approve', 'moderation.product.reject'] } } })).toBe(5);
      expect((await shop.notices()).length - before).toBe(5);
    });

    it('правка поставщика во время одобрения: на витрину попадает только проверенное', async () => {
      for (let i = 0; i < 8; i++) {
        const p = await card(shop.supA.supplierId, { title: 'Проверенный' });
        const body = await form(p.id, { title: 'Непроверенный' });
        const chosen = await items([p.id]);
        const [res] = await Promise.all([batch({ decision: 'approve', items: chosen }), shop.supA.agent.put(`/api/supplier/products/${p.id}`).set('Origin', ORIGIN).send(body).expect(200)]);
        const after = await product(p.id);
        if (res.done) expect(after).toMatchObject({ title: 'Проверенный', moderationStatus: 'published', revisions: [{ status: 'pending' }] });
        else expect(after).toMatchObject({ title: 'Непроверенный', moderationStatus: 'pending', revisions: [] });
      }
    });

    it('вещь переезжает в одобренную карточку вместе с резервом, даже если её в этот миг покупают', async () => {
      const old = await productOf(shop.va);
      await shop.paid();
      const next = await card(shop.supA.supplierId, { variants: { create: { sku: 'Костюм-M', size: 'M', colorId, price: 400000, stock: 9 } } });
      await shop.prisma.productVariant.update({ where: { id: shop.va }, data: { movedToId: next.id } });
      const [res] = await Promise.all([batch({ decision: 'approve', items: await items([next.id]) }), shop.paid()]);
      expect(res).toEqual({ done: 1, skipped: [] });
      expect(await product(next.id)).toMatchObject({ moderationStatus: 'published', variants: [{ id: shop.va, reserved: 4 }] });
      expect(await product(old.id)).toMatchObject({ moderationStatus: 'hidden', autoHidden: true });
    });

    it('прежнюю карточку сохраняют в тот же миг, когда одобряют новую: вещи переехали, взаимных блокировок нет', async () => {
      const deadlocks = async () => {
        // База отдаёт счётчик не чаще раза в секунду
        await new Promise((r) => setTimeout(r, 1200));
        const [row] = await shop.prisma.$queryRaw<{ n: bigint }[]>`SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`;
        return Number(row.n);
      };
      const before = await deadlocks();
      for (let round = 1; round <= 8; round++) {
        const rows = (price: number) => ({ create: ['S', 'M', 'L'].map((size) => ({ sku: `MOVE-${round}-${size}`, size, colorId, price, stock: 5, weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 40 })) });
        const old = await card(shop.supA.supplierId, { moderationStatus: 'published', photos: 0, media: photos(3, true), variants: rows(300000) });
        const next = await card(shop.supA.supplierId, { variants: rows(310000) });
        await shop.prisma.productVariant.updateMany({ where: { productId: old.id }, data: { movedToId: next.id } });
        const body = await form(old.id);
        body.variants = body.variants.map((v: object) => ({ ...v, price: 3500 }));
        const [done, saved] = await Promise.all([batch({ decision: 'approve', items: await items([next.id]) }), shop.supA.agent.put(`/api/supplier/products/${old.id}`).set('Origin', ORIGIN).send(body)]);
        expect(done, `попытка ${round}`).toMatchObject({ done: 1 });
        // Сохранили раньше — записано; позже — вещей здесь уже нет, и об этом сказано
        expect([200, 409], saved.body.message).toContain(saved.status);
        expect([(await product(old.id)).variants.length, (await product(old.id)).moderationStatus, (await product(next.id)).variants.length]).toEqual([0, 'hidden', 3]);
      }
      expect((await deadlocks()) - before).toBe(0);
    });

    it('правки пачкой: одобрить и отклонить, сводка с названиями; отклонённая не трогает витрину', async () => {
      const made = [];
      for (const n of [1, 2, 3, 4]) {
        const p = await card(shop.supA.supplierId, { title: `Товар ${n}`, moderationStatus: 'published', publishedAt: new Date(), media: photos(3, true) });
        expect((await save(p.id, { title: `Правка ${n}` })).status).toBe(200);
        made.push(p);
      }
      await shop.prisma.productMedia.create({ data: { productId: made[2]!.id, type: 'photo', storageKey: 'public/products/test/extra.webp', position: 9 } });
      const revs = (await list('?tab=revisions')).items;
      expect(revs.map((r: { title: string }) => r.title)).toEqual(['Правка 1', 'Правка 2', 'Правка 3', 'Правка 4']);
      expect(revs[0].changes).toEqual([{ field: 'Название', before: 'Товар 1', after: 'Правка 1' }]);
      expect(await batch({ kind: 'revision', decision: 'approve', items: [{ id: revs[0].id }, { id: revs[1].id }] })).toEqual({ done: 2, skipped: [] });
      expect((await batch({ kind: 'revision', decision: 'reject', items: [{ id: revs[2].id }, { id: revs[3].id }, { id: revs[0].id }], reason: 'Фото не соответствует товару' }))).toMatchObject({ done: 2, skipped: [{ title: 'Правка 1', reason: expect.stringContaining('Правка не ждёт модерации') }] });
      expect((await Promise.all(made.map((p) => product(p.id)))).map((p) => [p.title, p.media.length])).toEqual([['Правка 1', 3], ['Правка 2', 3], ['Товар 3', 3], ['Товар 4', 3]]);
      expect((await shop.notices()).slice(-2)).toEqual(['Правки опубликованы: 2 товара', 'Правки отклонены: 2 товара']);
    });
  });

  it('уведомление об одобрении честно говорит, виден ли товар', async () => {
    const set = (data: Prisma.SupplierUpdateInput) => shop.prisma.supplier.update({ where: { id: shop.supA.supplierId }, data });
    const said = async (...cards: { id: string }[]) => {
      await batch({ decision: 'approve', items: await items(cards.map((c) => c.id)) });
      return (await shop.supA.agent.get('/api/supplier/notifications')).body.items[0].body;
    };
    const sup = shop.supA.supplierId;
    expect(await said(await card(sup))).toBe('Товар прошёл модерацию и появился на витрине.');
    expect(await said(await card(sup, { stock: 0 }))).toBe('Товар прошёл модерацию. Он появится на витрине, когда пополнится остаток.');
    expect(await said(await card(sup), await card(sup, { stock: 0 }))).toBe('Товары прошли модерацию и появились на витрине. Без остатка: 1 — их покупатели увидят, когда остаток пополнится.');
    await set({ status: 'paused' });
    expect(await said(await card(sup))).toBe('Товар прошёл модерацию. Он появится на витрине, когда продажи возобновятся.');
    expect(await said(await card(sup), await card(sup))).toBe('Товары прошли модерацию. Они появятся на витрине, когда продажи возобновятся.');
    await set({ status: 'active', payoutStatus: 'in_review' });
    const p = await card(sup);
    expect((await list()).items[0].supplier).toMatchObject({ status: 'active', payouts: false });
    expect(await said(p)).toBe('Товар прошёл модерацию. Он появится на витрине, когда вы подключите выплаты.');
  });

  describe('список', () => {
    it('фильтры, поиск по артикулу и по ссылке, данные для решения', async () => {
      const color = await shop.prisma.color.findFirstOrThrow({ where: { id: { not: colorId } } });
      const a = await card(shop.supA.supplierId, { submittedAt: new Date(Date.now() - 30 * HOUR), fabric: null, variants: { create: [{ sku: 'AA-1', size: 'S', colorId, price: 200000, oldPrice: 250000, stock: 0 }, { sku: 'AA-2', size: 'L', colorId: color.id, price: 300000, stock: 0 }] } });
      const b = await card(shop.supB.supplierId, { submittedAt: new Date(Date.now() - HOUR), photos: 2 });
      await shop.prisma.supplier.update({ where: { id: shop.supB.supplierId }, data: { status: 'paused' } });
      const ids = async (q: string) => (await list(q)).items.map((i: { id: string }) => i.id);
      expect(await ids('')).toEqual([a.id, b.id]);
      expect(await ids('?wait=24')).toEqual([a.id]);
      expect(await ids(`?supplierId=${shop.supB.supplierId}`)).toEqual([b.id]);
      expect(await ids('?q=aa-2')).toEqual([a.id]);
      expect(await ids(`?q=${encodeURIComponent(b.title.toUpperCase())}`)).toEqual([b.id]);
      const live = await productOf(shop.va);
      expect(await ids(`?tab=live&q=${encodeURIComponent(`https://example.ru/product/${live.slug}?size=M#reviews`)}`)).toEqual([live.id]);
      // Выбранный поставщик остаётся в списке, даже когда у него всё разобрано
      await shop.prisma.product.update({ where: { id: b.id }, data: { moderationStatus: 'draft' } });
      expect((await list(`?supplierId=${shop.supB.supplierId}`)).suppliers).toEqual([{ id: shop.supA.supplierId, name: 'ООО a@sup.ru', count: 1 }, { id: shop.supB.supplierId, name: 'ООО b@sup.ru', count: 0 }]);
      await shop.prisma.product.update({ where: { id: b.id }, data: { moderationStatus: 'pending' } });

      const [x, y] = (await list()).items;
      expect(x).toMatchObject({ brand: 'МедТекс', category: 'Костюмы', gender: 'Унисекс', priceFrom: 200000, priceTo: 300000, oldPrice: 250000, stock: 0, intro: 'Описание товара', missing: [], notes: ['Нет состава', 'Остаток 0'], past: null, supplier: { name: 'ООО a@sup.ru', status: 'active', payouts: true } });
      expect(x.colors).toHaveLength(2);
      expect(x.photos).toHaveLength(3);
      // Готовая копия 320 px, а не оригинал
      expect(x.photos[0].url).toMatch(/_thumb_w320\.v1\.webp$/);
      expect(y).toMatchObject({ missing: ['Фото: 2 из 3'], supplier: { status: 'paused' } });
    });

    it('правка: только изменённые поля, фото — сколько добавлено и убрано', async () => {
      const p = await card(shop.supA.supplierId, { moderationStatus: 'published', publishedAt: new Date(), media: photos(3, true) });
      const added = await shop.prisma.productMedia.create({ data: { productId: p.id, type: 'photo', storageKey: 'public/products/test/added.webp', position: 9 } });
      const media = (await product(p.id)).media.map((m) => m.id);
      const specialty = await shop.prisma.specialty.findFirstOrThrow();
      await save(p.id, { fabric: '100% хлопок', description: 'Новое описание', specialtyIds: [specialty.id], media: { order: [media[0], media[1], added.id], mainId: media[0] } });
      const rev = (await list('?tab=revisions')).items[0];
      expect(rev.changes).toEqual([
        { field: 'Состав', before: '65% ПЭ', after: '100% хлопок' },
        { field: 'Специальности', before: '—', after: specialty.name },
        { field: 'Описание', before: '', after: 'изменено' },
        { field: 'Фото и видео', before: '', after: '+1, −1' },
      ]);
      expect(rev).toMatchObject({ intro: 'Новое описание', photos: [{ isNew: false }, { isNew: false }, { isNew: true }] });
      // На вкладке «На витрине» — то, что видит покупатель
      expect((await list(`?tab=live&supplierId=${shop.supA.supplierId}`)).items.find((i: { id: string }) => i.id === p.id).photos).toHaveLength(3);
    });

    it('запросов к базе столько же на сто товаров, сколько на один; после решений пустой последней страницы нет', async () => {
      const client = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
      let n = 0;
      client.$on('query', () => void n++);
      const queue = new ModerationQueueService(client as never, app.get(MediaService), app.get(StorageService), app.get(JobsService));
      const cost = async (tab: 'new' | 'revisions' | 'live') => {
        n = 0;
        const res = await queue.list({ tab, wait: 0, q: '', page: 5 });
        // Prisma сообщает о запросе чуть позже, чем отдаёт его ответ
        await new Promise((r) => setTimeout(r, 50));
        return { n, got: res.items.length, page: res.page };
      };
      try {
        const make = async (i: number) => {
          await card(i % 2 ? shop.supA.supplierId : shop.supB.supplierId);
          const p = await card(shop.supA.supplierId, { moderationStatus: 'published', publishedAt: new Date() });
          await shop.prisma.productRevision.create({ data: { productId: p.id, data: { title: 'Правка', brandId, categoryId, gender: 'unisex', fabric: '', treatment: '', washing: '', description: '', premium: false, specialtyIds: [], media: { order: [], mainId: null, removed: [] } } } });
        };
        await make(0);
        await make(1);
        const few = [await cost('new'), await cost('revisions'), await cost('live')];
        for (let i = 0; i < 40; i++) await make(i);
        const many = [await cost('new'), await cost('revisions'), await cost('live')];
        expect(many.map((c) => c.got)).toEqual([42, 42, 44]);
        expect(many.map((c) => c.n)).toEqual(few.map((c) => c.n));
        expect(many.map((c) => c.page)).toEqual([1, 1, 1]);
        expect(Math.max(...many.map((c) => c.n))).toBeLessThan(25);
      } finally {
        await client.$disconnect();
      }
    });
  });

  it('поставщик отправляет на модерацию пачкой: неполные и опубликованные пропускаются, фид по-прежнему ведёт карточку', async () => {
    const sup = shop.supA.supplierId;
    const again = await card(sup, { title: 'А снова', moderationStatus: 'rejected', rejectReason: 'Неверная категория', submittedAt: new Date(Date.now() - 50 * HOUR), source: 'yml' });
    const draft = await card(sup, { title: 'Б черновик', moderationStatus: 'draft', submittedAt: null });
    const few = await card(sup, { title: 'В мало фото', moderationStatus: 'draft', photos: 1, description: null });
    const waits = await card(sup, { title: 'Г ждёт' });
    const live = await productOf(shop.va);
    const foreign = await card(shop.supB.supplierId, { moderationStatus: 'draft' });
    const res = await post(shop.supA.agent, '/supplier/products/bulk-submit', { ids: [again.id, draft.id, few.id, waits.id, live.id, foreign.id] }).expect(200);
    expect(res.body).toEqual({
      submitted: 2,
      skipped: [
        { id: few.id, title: 'В мало фото', reason: 'Нельзя отправить на модерацию: нужно минимум 3 фото (сейчас 1); добавьте описание' },
        { id: waits.id, title: 'Г ждёт', reason: 'Уже на модерации' },
        { id: live.id, title: 'Костюм', reason: 'Отправить на модерацию можно черновик или отклонённый товар' },
      ],
    });
    const after = await product(again.id);
    expect(after).toMatchObject({ moderationStatus: 'pending', rejectReason: null, manualOverride: false });
    expect(Date.now() - after.submittedAt!.getTime()).toBeLessThan(HOUR);
    expect((await product(foreign.id)).moderationStatus).toBe('draft');
    expect((await audit('product.submit')).map((r) => r.entityId).sort()).toEqual([again.id, draft.id].sort());
    expect((await post(shop.admin, '/supplier/products/bulk-submit', { ids: [draft.id] })).status).toBe(403);
  });
});
