import type { INestApplication } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ORIGIN, agent, bootApp, type Agent } from './helpers';
import { makeShop, type Shop } from './shop';

/**
 * Товар остаётся в заказе, корзине, отзыве, подписке и заявке и после снятия с витрины, а страницы у него уже нет.
 * onSite говорит экрану, ставить ли ссылку: без него она вела бы на «Такой страницы нет».
 */
describe('ссылки на товар, которого может уже не быть на сайте', () => {
  let app: INestApplication;
  let shop: Shop;
  let number: string;
  let stylistId: string;
  let leadId: string;
  let articleId: string;

  beforeAll(async () => {
    app = await bootApp();
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    shop = await makeShop(app);
    const { prisma, va } = shop;
    const variant = await prisma.productVariant.findUniqueOrThrow({ where: { id: va }, include: { product: true } });
    const buyer = await prisma.user.findUniqueOrThrow({ where: { email: 'buyer@example.ru' } });
    ({ number } = await shop.paid());
    await prisma.review.create({ data: { productId: variant.productId, userId: buyer.id, authorName: 'Елена', rating: 5, fit: 'true_to_size', text: 'Хороший костюм', status: 'pending' } });
    await prisma.restockSubscription.create({ data: { variantId: va, userId: buyer.id, email: buyer.email } });
    await prisma.capsule.create({ data: { userId: buyer.id, variantNo: 1, total: 400000, items: { create: { slot: 'top', productId: variant.productId, variantId: va } } } });
    stylistId = (await prisma.stylistRequest.create({ data: { userId: buyer.id, question: 'Подойдёт ли мне костюм?', sharePhotos: false } })).id;
    const item = { slot: 'top', slotLabel: 'Верх', variantId: va, slug: variant.product.slug, title: 'Костюм', brand: 'МедТекс', color: 'Белый', size: 'M', price: 400000, oldPrice: null };
    leadId = (await prisma.premiumLead.create({ data: { name: 'Анна', phone: '+79990000000', contact: 'phone', capsule: { variantNo: 1, title: 'Капсула', size: 'M', total: 400000, budget: null, items: [item] } as Prisma.InputJsonValue, answers: {} } })).id;
    articleId = (await prisma.article.create({ data: { title: 'О ткани', slug: 'o-tkani', body: '<p>Текст</p>', status: 'published', publishedAt: new Date(), supplierId: shop.supA.supplierId } })).id;
  });

  const get = async (path: string, who: Agent) => (await who.get(`/api${path}`).expect(200)).body;
  /** Ставится ли ссылка на товар на каждом экране, где он остаётся */
  const links = async () => {
    const { buyer, admin, va, prisma } = shop;
    const { productId, product } = await prisma.productVariant.findUniqueOrThrow({ where: { id: va }, include: { product: true } });
    const live = (await get('/admin/moderation?tab=live', admin)).items as { productId: string; onSite: boolean }[];
    const stylist = (await get(`/admin/stylist/${stylistId}`, admin)).capsule as { title: string; slug: string | null }[];
    return {
      page: (await agent(app).get(`/api/catalog/products/${product.slug}`)).status === 200,
      order: (await get(`/orders/${number}`, buyer)).shipments[0].items[0].onSite,
      cart: (await buyer.post('/api/cart/check').set('Origin', ORIGIN).send({ lines: [{ variantId: va, qty: 1 }] })).body.items[0].product.onSite,
      review: (await get('/me/reviews', buyer)).reviews[0].onSite,
      restock: (await get('/me/restock', buyer))[0].onSite,
      reviewQueue: (await get('/admin/reviews', admin)).items[0].onSite,
      moderationList: live.find((i) => i.productId === productId)?.onSite ?? false,
      moderationCard: (await get(`/admin/moderation/products/${productId}`, admin)).onSite,
      stylist: stylist.find((i) => i.title === 'Костюм')?.slug === product.slug,
      premium: (await get(`/admin/premium/${leadId}`, admin)).capsule.items[0].onSite,
    };
  };
  const every = (value: boolean) => Object.fromEntries(['page', 'order', 'cart', 'review', 'restock', 'reviewQueue', 'moderationList', 'moderationCard', 'stylist', 'premium'].map((k) => [k, value]));
  const product = (data: Prisma.ProductUpdateManyMutationInput) => shop.prisma.product.updateMany({ where: { supplierId: shop.supA.supplierId }, data });
  const supplier = (data: Prisma.SupplierUpdateInput) => shop.prisma.supplier.update({ where: { id: shop.supA.supplierId }, data });

  it('товар в продаже — ссылка есть везде', async () => {
    expect(await links()).toEqual(every(true));
  });

  it('снятый с витрины и товар приостановленного или отключённого от выплат поставщика — ссылки нет нигде', async () => {
    await product({ moderationStatus: 'hidden' });
    expect(await links()).toEqual(every(false));
    await product({ moderationStatus: 'published' });
    await supplier({ status: 'paused' });
    expect(await links()).toEqual(every(false));
    await supplier({ status: 'active', payoutStatus: 'not_connected' });
    expect(await links()).toEqual(every(false));
  });

  it('название товара без ссылки остаётся', async () => {
    await product({ moderationStatus: 'hidden' });
    expect((await get(`/admin/stylist/${stylistId}`, shop.admin)).capsule[0]).toMatchObject({ title: 'Костюм', slug: null });
    expect((await get(`/orders/${number}`, shop.buyer)).shipments[0].items[0].title).toBe('Костюм');
  });

  it('материал заблокированного поставщика на сайте не открыть', async () => {
    const onSite = async () => (await get(`/admin/content/article/${articleId}`, shop.admin)).onSite;
    const page = async () => (await agent(app).get('/api/journal/articles/o-tkani')).status;
    expect([await onSite(), await page()]).toEqual([true, 200]);
    await supplier({ status: 'blocked' });
    expect([await onSite(), await page()]).toEqual([false, 404]);
  });
});
