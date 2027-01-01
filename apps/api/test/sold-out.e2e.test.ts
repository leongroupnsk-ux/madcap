import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductStatsService } from '../src/analytics/product-stats.service';
import { RestockService } from '../src/favorites/restock.service';
import { ORIGIN, agent, bootApp, mails } from './helpers';
import { KAZAN, makeShop, type Shop } from './shop';

/** Раскупленный товар (Ж2): страница открывается, купить нельзя, подписка на поступление работает */
describe('раскупленный товар', () => {
  let app: INestApplication;
  let shop: Shop;
  let p: { id: string; slug: string };
  let white: string;
  let teal: string;
  const anon = () => agent(app);
  const page = async (slug = p.slug) => anon().get(`/api/catalog/products/${slug}`);
  const stock = (variantId: string, n: number) => shop.prisma.productVariant.update({ where: { id: variantId }, data: { stock: n } });
  const letters = (to: string) => mails(app).filter((m) => m.to === to && /снова в наличии/i.test(m.subject));

  beforeAll(async () => {
    app = await bootApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    shop = await makeShop(app);
    // «Костюм» двух размеров и цветов, не осталось ничего
    white = shop.va;
    const v = await shop.prisma.productVariant.findUniqueOrThrow({ where: { id: white } });
    const other = await shop.prisma.color.findFirstOrThrow({ where: { id: { not: v.colorId } } });
    teal = (await shop.prisma.productVariant.create({ data: { productId: v.productId, sku: 'Костюм-L', size: 'L', colorId: other.id, price: 450_000, oldPrice: 500_000, stock: 0 } })).id;
    await stock(white, 0);
    p = await shop.prisma.product.update({ where: { id: v.productId }, data: { description: 'Плотная ткань' }, select: { id: true, slug: true } });
  });

  it('ответ 200 с пометкой и всеми вариантами, отзывы открываются; товар в наличии — без пометки', async () => {
    await shop.prisma.review.create({
      data: { productId: p.id, userId: (await shop.prisma.user.findUniqueOrThrow({ where: { email: 'buyer@example.ru' } })).id, authorName: 'Елена С.', rating: 5, fit: 'true_to_size', text: 'Сел хорошо, ткань плотная', status: 'approved', publishedAt: new Date() },
    });
    const res = await page();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ soldOut: true, title: 'Костюм', description: 'Плотная ткань', reviews: { count: 1, avg: 5 }, category: { slug: 'kostyumy' } });
    expect(res.body.variants.map((v: { size: string; stock: number; price: number }) => [v.size, v.stock, v.price])).toEqual([['M', 0, 400_000], ['L', 0, 450_000]]);
    expect((await anon().get(`/api/catalog/products/${p.slug}/reviews`)).body).toMatchObject({ summary: { count: 1 }, items: [{ text: 'Сел хорошо, ткань плотная' }] });

    await stock(teal, 1);
    expect((await page()).body).toMatchObject({ soldOut: false });
  });

  it('«Посмотреть похожие»: свой раздел, если в нём есть что купить, иначе родительский, иначе — весь каталог', async () => {
    const { category, product } = shop.prisma;
    const halat = { id: (await shop.prisma.productVariant.findUniqueOrThrow({ where: { id: shop.vb } })).productId };
    const similar = async () => (await page()).body.similar;
    expect(await similar()).toEqual({ name: 'Костюмы', slug: 'kostyumy' });
    const parent = await category.create({ data: { name: 'Обувь-тест', slug: 'so-obuv' } });
    const child = await category.create({ data: { name: 'Кроксы-тест', slug: 'so-kroksy', parentId: parent.id } });
    const other = await category.create({ data: { name: 'Сабо-тест', slug: 'so-sabo', parentId: parent.id } });
    try {
      await product.update({ where: { id: p.id }, data: { categoryId: child.id } });
      expect(await similar()).toBeNull();
      // В соседнем подразделе товары есть — ведём в общий раздел
      await product.update({ where: { id: halat.id }, data: { categoryId: other.id } });
      expect(await similar()).toEqual({ name: 'Обувь-тест', slug: 'so-obuv' });
      await product.update({ where: { id: halat.id }, data: { categoryId: child.id } });
      expect(await similar()).toEqual({ name: 'Кроксы-тест', slug: 'so-kroksy' });
      // Товар в наличии ссылку не показывает
      await stock(teal, 1);
      expect(await similar()).toBeNull();
    } finally {
      await product.deleteMany({ where: { categoryId: { in: [parent.id, child.id, other.id] } } });
      await category.deleteMany({ where: { id: { in: [child.id, other.id] } } });
      await category.delete({ where: { id: parent.id } });
    }
  });

  it('подборка, в которой всё раскуплено, на странице товара не показана; с другим товаром в наличии — показана с верным числом', async () => {
    const halat = (await shop.prisma.productVariant.findUniqueOrThrow({ where: { id: shop.vb } })).productId;
    const collection = (slug: string, ids: string[]) => shop.prisma.collection.create({ data: { title: slug, slug, status: 'published', publishedAt: new Date(), products: { create: ids.map((productId, position) => ({ productId, position })) } } });
    await collection('letnyaya', [p.id]);
    await collection('zimnyaya', [p.id, halat]);
    const shown = async () => (await page()).body.collections.map((c: { slug: string; count: number }) => [c.slug, c.count]).sort();
    expect(await shown()).toEqual([['zimnyaya', 1]]);
    await stock(white, 1);
    expect(await shown()).toEqual([['letnyaya', 1], ['zimnyaya', 2]]);
  });

  it('купить нельзя: ни в корзине, ни при оформлении, и доставку до покупателя не считаем', async () => {
    const lines = [{ variantId: white, qty: 1 }];
    expect((await anon().post('/api/cart/check').set('Origin', ORIGIN).send({ lines })).body.items[0]).toMatchObject({ available: false });
    expect((await anon().get(`/api/catalog/variants?ids=${white},${teal}`)).body).toEqual([]);
    const order = await shop.buyer.post('/api/orders').set('Origin', ORIGIN).send({
      lines, recipient: { name: 'Елена Смирнова', phone: '+7 (999) 123-45-67', email: 'buyer@example.ru' },
      delivery: { [shop.supA.supplierId]: { type: 'pvz', cityCode: KAZAN, city: 'Казань', pvzCode: '424-PVZ1', pvzAddress: 'ул. Ленина, 12' } },
    });
    expect([order.status, order.body.code]).toEqual([409, 'cart_changed']);
    expect(await shop.prisma.order.count()).toBe(0);
    expect((await anon().get(`/api/catalog/products/${p.slug}/delivery`)).status).toBe(404);
  });

  it('в каталоге, поиске, подсказках, на главной и в карте сайта его нет', async () => {
    const q = encodeURIComponent('костюм');
    for (const path of ['products', `products?q=${q}`, 'products?category=kostyumy&sort=price_asc', `suggest?q=${q}`, 'home', 'sitemap']) {
      const res = await anon().get(`/api/catalog/${path}`).expect(200);
      expect(JSON.stringify(res.body), path).not.toContain(p.slug);
    }
    await stock(white, 2);
    expect(JSON.stringify((await anon().get(`/api/catalog/products?q=${q}`)).body)).toContain(p.slug);
  });

  it('подписка гостя и вошедшего: письмо приходит с поступлением, ссылка из него открывает товар, который снова можно купить', async () => {
    const subscribe = (who: ReturnType<typeof anon>, body: object) => who.post('/api/restock').set('Origin', ORIGIN).send(body);
    expect((await subscribe(anon(), { variantId: white, email: 'guest@example.ru' })).body.errors.consent).toBeTruthy();
    await subscribe(anon(), { variantId: white, email: 'guest@example.ru', consent: true }).expect(200);
    await subscribe(shop.buyer, { variantId: teal }).expect(200);
    expect((await shop.buyer.get(`/api/me/restock/product/${p.id}`)).body).toEqual([teal]);
    // Подтверждение гостю ведёт на страницу раскупленного товара — она уже открывается
    expect(mails(app).filter((m) => m.to === 'guest@example.ru').at(-1)!.text).toContain(`/product/${p.slug}`);

    const restock = app.get(RestockService);
    expect(await restock.run({})).toEqual({ sent: 0 });
    await stock(white, 3);
    expect(await restock.run({})).toEqual({ sent: 1 });
    expect(letters('guest@example.ru')).toHaveLength(1);
    expect(letters('buyer@example.ru')).toHaveLength(0);
    const link = /\/product\/([\w-]+)/.exec(letters('guest@example.ru')[0]!.text)![1]!;
    expect((await page(link)).body).toMatchObject({ soldOut: false });
    await stock(teal, 1);
    expect(await restock.run({})).toEqual({ sent: 1 });
    expect(letters('buyer@example.ru')).toHaveLength(1);
    expect(await restock.run({})).toEqual({ sent: 0 });
  });

  it('страницы нет, если товар не опубликован, снят, без вариантов или поставщик не продаёт', async () => {
    const gone = async (what: string) => {
      expect((await page()).status, what).toBe(404);
      expect((await anon().get(`/api/catalog/products/${p.slug}/reviews`)).status, what).toBe(404);
    };
    for (const moderationStatus of ['draft', 'pending', 'rejected', 'hidden'] as const) {
      await shop.prisma.product.update({ where: { id: p.id }, data: { moderationStatus } });
      await gone(moderationStatus);
    }
    await shop.prisma.product.update({ where: { id: p.id }, data: { moderationStatus: 'published' } });
    const supplier = (data: object) => shop.prisma.supplier.update({ where: { id: shop.supA.supplierId }, data });
    for (const status of ['paused', 'blocked'] as const) {
      await supplier({ status });
      await gone(status);
    }
    await supplier({ status: 'active', payoutStatus: 'not_connected' });
    await gone('выплаты не подключены');
    await supplier({ payoutStatus: 'active' });
    expect((await page()).status).toBe(200);
    await shop.prisma.productVariant.deleteMany({ where: { productId: p.id } });
    await gone('без вариантов');
    expect((await page(`net-${randomUUID()}`)).status).toBe(404);
  });

  it('избранное: у раскупленного есть ссылка на страницу, у снятого с продажи — нет', async () => {
    const card = async () => (await anon().get(`/api/catalog/favorites?ids=${p.id}`)).body.items[0];
    expect(await card()).toMatchObject({ available: false, listed: true });
    await stock(white, 1);
    expect(await card()).toMatchObject({ available: true, listed: true });
    await shop.prisma.product.update({ where: { id: p.id }, data: { moderationStatus: 'rejected' } });
    expect(await card()).toMatchObject({ available: false, listed: false });
  });

  it('просмотры раскупленного не считаются: конверсия поставщика не падает из-за того, что купить нечего', async () => {
    const seen = vi.spyOn(app.get(ProductStatsService), 'viewOnce');
    try {
      await page();
      expect(seen).not.toHaveBeenCalled();
      await stock(white, 1);
      await page();
      expect(seen.mock.calls.map(([id]) => id)).toEqual([p.id]);
    } finally {
      seen.mockRestore();
    }
  });
});
