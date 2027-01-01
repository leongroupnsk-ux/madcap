import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../src/common/prisma.service';
import { catalogChanged } from '../src/storefront/catalog-cache';
import { RedisService } from '../src/common/redis.service';
import { arrange, recommendedScore, type Place } from '../src/storefront/ranking';
import { ORIGIN, agent, bootApp, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

const DAY = 86_400_000;

describe('порядок «Рекомендуемых»: расчёт', () => {
  const place = (id: string, rank = 0): Place => ({ id, supplier: id[0], rank });
  const order = (ids: string, fits?: string) => arrange(ids.split(' ').map((id) => place(id)), fits === undefined ? null : new Set(fits.split(' '))).join(' ');

  it('не больше двух товаров одного поставщика подряд, пока есть чужие; остальной порядок не меняется', () => {
    expect(order('a1 a2 a3 a4 b1 c1 a5')).toBe('a1 a2 b1 a3 a4 c1 a5');
    expect(order('a1 b1 a2 b2')).toBe('a1 b1 a2 b2');
    // Чужих не осталось — идут подряд
    expect(order('a1 a2 a3 b1 a4 a5')).toBe('a1 a2 b1 a3 a4 a5');
    expect(order('a1 a2 a3')).toBe('a1 a2 a3');
    expect(arrange([])).toEqual([]);
  });

  it('подходящие — выше, поставщики чередуются в каждой группе и на их границе', () => {
    expect(order('a1 b1 a2 c1 b2', 'c1 b2')).toBe('c1 b2 a1 b1 a2');
    expect(order('a1 a2 a3 a4 b1', 'a2 a3')).toBe('a2 a3 b1 a1 a4');
  });

  it('точность ответа на запрос важнее анкеты', () => {
    expect(arrange([place('a1', 2), place('b1', 2), place('c1', 4)], new Set(['b1', 'c1']))).toEqual(['b1', 'a1', 'c1']);
  });

  it('свежесть и популярность вместе: новинка выше забытого товара, хит — выше новинки, порядок не меняется за день', () => {
    const now = Date.UTC(2027, 0, 20, 12);
    const at = (days: number) => new Date(now - days * DAY);
    expect(recommendedScore(0, at(0), now)).toBeGreaterThan(recommendedScore(5, at(200), now));
    expect(recommendedScore(200, at(200), now)).toBeGreaterThan(recommendedScore(0, at(0), now));
    expect(recommendedScore(0, at(3), now)).toBe(recommendedScore(0, at(3), now + 11 * 3_600_000));
    expect(recommendedScore(0, null, now)).toBe(0);
  });
});

describe('порядок товаров в каталоге', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: Agent;
  let a: { agent: Agent; supplierId: string };
  let b: { agent: Agent; supplierId: string };
  let c: { agent: Agent; supplierId: string };

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
  });
  beforeEach(async () => {
    await resetDb(app);
    admin = await makeUser(app, 'admin@example.ru', 'admin');
    a = await makeSupplier(app, admin, 'a@sup.ru', '7707083893');
    b = await makeSupplier(app, admin, 'b@sup.ru', '7736050003');
    c = await makeSupplier(app, admin, 'c@sup.ru', '7728168971');
    await prisma.supplier.updateMany({ data: { payoutStatus: 'active' } });
  });
  afterAll(async () => {
    await app.close();
  });

  /** days — сколько дней назад опубликован */
  async function product(title: string, days: number, opts: { supplierId?: string; size?: string; height?: string; gender?: 'female' | 'male'; specialtyId?: string; price?: number; externalId?: string; category?: string } = {}) {
    const brand = await prisma.brand.upsert({ where: { name: 'МедТекс' }, update: {}, create: { name: 'МедТекс', slug: 'medteks' } });
    const cat = await prisma.category.findUniqueOrThrow({ where: { slug: opts.category ?? 'kostyumy' } });
    const color = await prisma.color.findFirstOrThrow({ where: { name: 'Белый' } });
    return prisma.product.create({
      data: {
        supplierId: opts.supplierId ?? a.supplierId, brandId: brand.id, categoryId: cat.id, title, slug: `o-${Math.random().toString(36).slice(2, 10)}`, gender: opts.gender ?? 'unisex', moderationStatus: 'published',
        publishedAt: new Date(Date.now() - days * DAY), externalId: opts.externalId,
        specialties: { create: opts.specialtyId ? [{ specialtyId: opts.specialtyId }] : [] },
        variants: { create: [{ sku: `${title}-1`, size: opts.size ?? 'M', heightRange: opts.height, colorId: color.id, price: (opts.price ?? 3000) * 100, stock: 5 }] },
      },
      include: { variants: true },
    });
  }
  type P = Awaited<ReturnType<typeof product>>;
  let number = 500_000;
  async function sell(p: P, qty: number, opts: { status?: 'delivered' | 'cancelled' | 'rejected' | 'returned' | 'awaiting_payment'; days?: number; returned?: number; userId?: string } = {}) {
    const buyer = opts.userId ?? (await prisma.user.upsert({ where: { email: 'sales@example.ru' }, update: {}, create: { email: 'sales@example.ru', passwordHash: 'x' } })).id;
    const paidAt = opts.status === 'awaiting_payment' ? null : new Date(Date.now() - (opts.days ?? 1) * DAY);
    await prisma.order.create({
      data: {
        number: String(++number), userId: buyer, status: 'paid', paymentStatus: 'succeeded', goodsTotal: 1, deliveryTotal: 0, total: 1, recipientName: 'Б', recipientPhone: '+79990000000', recipientEmail: 'sales@example.ru', expiresAt: new Date(),
        shipments: {
          create: {
            no: 1, supplierId: p.supplierId, status: opts.status ?? 'delivered', paidAt, deliveryType: 'pvz', tariffCode: 136, cityCode: 44, address: 'М', deliveryPrice: 0, periodMin: 1, periodMax: 2, goodsTotal: 1, commissionBp: 1000, commission: 0,
            items: { create: { variantId: p.variants[0].id, title: p.title, brand: 'Б', sku: 'S', size: 'M', color: 'Белый', price: 1, qty, returnedQty: opts.returned ?? 0 } },
          },
        },
      },
    });
  }
  const titles = async (query: object = {}, who: Agent = agent(app)) => (await who.get('/api/catalog/products').query(query).expect(200)).body.items.map((i: { title: string }) => i.title) as string[];
  const quiz = (who: Agent, specialtyIds: string[]) =>
    who.put('/api/me/profile').set('Origin', ORIGIN).send({ gender: 'female', name: 'Елена', age: 31, heightCm: 172, weightKg: 60, sizeTop: 'M', sizeBottom: 'M', sizeShoes: '38', dressCode: 'free', specialtyIds, budgetRange: '10_15', complete: true }).expect(200);

  it('у покупателя с анкетой подходящие вещи выше, и порядок не такой, как у «Новинок»; гостю и общему кэшу это не мешает', async () => {
    const surgeon = await prisma.specialty.findFirstOrThrow({ where: { name: 'Хирург' } });
    const other = await prisma.specialty.upsert({ where: { slug: 'order-test' }, update: {}, create: { name: 'Логопед', slug: 'order-test', groupId: surgeon.groupId } });
    await product('Мужской', 1, { gender: 'male' });
    await product('Не тот размер', 2, { supplierId: b.supplierId, size: 'XXL' });
    await product('Подходит', 3, { supplierId: b.supplierId, specialtyId: surgeon.id });
    await product('Не та специальность', 4, { supplierId: c.supplierId, specialtyId: other.id });
    await product('Подходит всем', 5, { supplierId: c.supplierId });
    const buyer = await makeUser(app, 'buyer@example.ru');
    const fresh = ['Мужской', 'Не тот размер', 'Подходит', 'Не та специальность', 'Подходит всем'];
    process.env.CATALOG_CACHE = 'on';
    try {
      // Анкеты ещё нет — порядок общий
      expect(await titles({}, buyer)).toEqual(fresh);
      await quiz(buyer, [surgeon.id]);
      const mine = (await buyer.get('/api/catalog/products')).body.items as { title: string; fits: boolean }[];
      expect(mine.map((i) => i.title)).toEqual(['Подходит', 'Подходит всем', 'Мужской', 'Не тот размер', 'Не та специальность']);
      // Наверху ровно те, у кого метка «Подходит вам»
      expect(mine.map((i) => i.fits)).toEqual([true, true, false, false, false]);
      expect(await titles({ sort: 'new' }, buyer)).toEqual(fresh);
      expect(await titles()).toEqual(fresh);
      expect(await titles({ fit: 1 }, buyer)).toEqual(['Подходит', 'Подходит всем']);
      expect(await titles({ fit: 1, sort: 'new' }, buyer)).toEqual(['Подходит', 'Подходит всем']);
    } finally {
      process.env.CATALOG_CACHE = 'off';
    }
    await prisma.productSpecialty.deleteMany({ where: { specialtyId: other.id } });
    await prisma.specialty.delete({ where: { id: other.id } });
  });

  it('наверх поднимаются ровно те вещи, на которых метка «Подходит вам»: любые размеры, ростовки и разделы', async () => {
    const surgeon = await prisma.specialty.findFirstOrThrow({ where: { name: 'Хирург' } });
    for (const [slug, name, slot] of [['halaty', 'Халаты', 'gown'], ['obuv', 'Обувь', 'shoes'], ['golovnye-ubory', 'Головные уборы', 'headwear'], ['zhilety', 'Жилеты', null]] as const) {
      await prisma.category.upsert({ where: { slug }, update: { slot }, create: { slug, name, slot } });
    }
    const buyer = await makeUser(app, 'buyer@example.ru');
    await quiz(buyer, [surgeon.id]);
    let n = 0;
    for (const category of ['kostyumy', 'halaty', 'obuv', 'golovnye-ubory', 'zhilety'])
      for (const size of category === 'obuv' ? ['38', '41', '37–38'] : ['M', 'XL', 'M–L', 'ONE SIZE'])
        for (const height of [undefined, '170–176', '182–188']) {
          n += 1;
          await product(`Вещь ${n}`, n % 7, { category, size, height, gender: n % 5 === 0 ? 'male' : n % 3 === 0 ? 'female' : undefined });
        }
    const { items } = (await buyer.get('/api/catalog/products').query({ perPage: 60 })).body as { items: { title: string; fits: boolean }[] };
    expect(items).toHaveLength(n);
    const fits = items.filter((i) => i.fits).map((i) => i.title);
    expect(fits.length).toBeGreaterThan(10);
    expect(fits.length).toBeLessThan(n - 10);
    expect(items.slice(0, fits.length).map((i) => i.title)).toEqual(fits);
    expect(await titles({ fit: 1, perPage: 60 }, buyer)).toEqual(fits);
  });

  it('поставщики чередуются, страницы не повторяют и не теряют товары', async () => {
    for (let i = 0; i < 6; i++) await product(`А${i}`, i);
    for (let i = 0; i < 3; i++) await product(`Б${i}`, 10 + i, { supplierId: b.supplierId });
    await product('В0', 20, { supplierId: c.supplierId });
    const all = await titles();
    expect(all).toEqual(['А0', 'А1', 'Б0', 'А2', 'А3', 'Б1', 'А4', 'А5', 'Б2', 'В0']);
    const pages = await Promise.all([1, 2, 3, 4].map((page) => titles({ page, perPage: 3 })));
    expect(pages.flat()).toEqual(all);
    // «Новинки» — строго по дате
    expect(await titles({ sort: 'new' })).toEqual(['А0', 'А1', 'А2', 'А3', 'А4', 'А5', 'Б0', 'Б1', 'Б2', 'В0']);
  });

  it('«Популярные»: продажи за 90 дней важнее избранного и просмотров; отменённое, вернувшееся и старое не считается', async () => {
    const p = {
      fresh: await product('Новинка', 1),
      sold: await product('Продаётся', 50),
      liked: await product('В избранном', 40),
      seen: await product('Смотрят', 30),
      cancelled: await product('Отменили', 20),
      returned: await product('Вернули', 21),
      old: await product('Продавалось давно', 22),
    };
    await sell(p.sold, 2);
    await sell(p.cancelled, 9, { status: 'cancelled' });
    await sell(p.cancelled, 9, { status: 'rejected' });
    await sell(p.cancelled, 9, { status: 'awaiting_payment' });
    await sell(p.returned, 9, { status: 'returned' });
    await sell(p.returned, 9, { returned: 9 });
    await sell(p.old, 50, { days: 100 });
    const fans = await Promise.all([1, 2, 3].map((i) => prisma.user.create({ data: { email: `fan${i}@example.ru`, passwordHash: 'x' } })));
    await prisma.favorite.createMany({ data: fans.map((u) => ({ userId: u.id, productId: p.liked.id })) });
    await prisma.productDailyStat.create({ data: { productId: p.seen.id, day: new Date(), views: 40, cartAdds: 1 } });
    // Равные — сначала новые
    expect(await titles({ sort: 'popular' })).toEqual(['Продаётся', 'В избранном', 'Смотрят', 'Новинка', 'Отменили', 'Вернули', 'Продавалось давно']);

    // Оценка — поправка, а не главное: пятёрки поднимают из двух равных, но не выше продаж
    await prisma.productDailyStat.create({ data: { productId: p.fresh.id, day: new Date(), views: 40, cartAdds: 1 } });
    await prisma.review.createMany({ data: fans.map((u) => ({ productId: p.seen.id, userId: u.id, authorName: 'А', rating: 5, fit: 'true_to_size' as const, text: 'Хорошо', status: 'approved' as const })) });
    expect((await titles({ sort: 'popular' })).slice(0, 4)).toEqual(['Продаётся', 'В избранном', 'Смотрят', 'Новинка']);
    // «Рекомендуемые»: старый товар с продажами поднимается над более новыми без них
    const all = await titles();
    expect(all.indexOf('Продаётся')).toBeLessThan(all.indexOf('Отменили'));
  });

  it('между страницами товары не теряются и не повторяются: просмотры и правки каталога не сдвигают порядок в течение дня', async () => {
    const list = [];
    for (let i = 0; i < 45; i++) list.push(await product(`Т${String(i).padStart(2, '0')}`, 40 + i, { supplierId: [a, b, c][i % 3]!.supplierId }));
    process.env.CATALOG_CACHE = 'on';
    try {
      for (const sort of [undefined, 'popular']) {
        const first = await titles({ sort, perPage: 15 });
        // Товар со второй страницы посмотрели, а каталог тем временем изменился: очередь страниц посчитается заново
        const seen = list[sort ? 20 : 17]!;
        await agent(app).get(`/api/catalog/products/${seen.slug}`).set('User-Agent', 'Mozilla/5.0 Chrome/130.0 Safari/537.36').expect(200);
        await vi.waitFor(async () => expect(await prisma.productDailyStat.count({ where: { productId: seen.id } })).toBe(1), { timeout: 3000 });
        await catalogChanged(app.get(RedisService));
        const all = [...first, ...(await titles({ sort, perPage: 15, page: 2 })), ...(await titles({ sort, perPage: 15, page: 3 }))];
        expect(all, sort).toHaveLength(45);
        expect([...new Set(all)].sort(), sort).toEqual(list.map((p) => p.title));
      }
    } finally {
      process.env.CATALOG_CACHE = 'off';
    }
  });

  it('добавление в корзину — одно на покупателя и товар в сутки: повторы и количество товар не поднимают', async () => {
    const pushed = await product('Добавляют по кругу', 30);
    const liked = await product('Добавили двое', 31, { supplierId: b.supplierId });
    const buyer = await makeUser(app, 'buyer@example.ru');
    const put = (who: Agent, ...lines: [P, number][]) => who.put('/api/cart').set('Origin', ORIGIN).send({ lines: lines.map(([p, qty]) => ({ variantId: p.variants[0].id, qty })) }).expect(200);
    for (let i = 1; i <= 5; i++) {
      await put(buyer, [pushed, i]);
      await put(buyer);
    }
    await put(buyer, [liked, 1]);
    await put(await makeUser(app, 'other@example.ru'), [liked, 1]);
    const adds = async () => Object.fromEntries((await prisma.productDailyStat.findMany({ include: { product: true } })).map((s) => [s.product.title, s.cartAdds]));
    expect(await adds()).toEqual({ 'Добавляют по кругу': 1, 'Добавили двое': 2 });
    expect(await titles({ sort: 'popular' })).toEqual(['Добавили двое', 'Добавляют по кругу']);
    // Без Redis проверить повтор нечем — добавление считается
    const soft = vi.spyOn(app.get(RedisService), 'soft').mockResolvedValue(null);
    try {
      await put(buyer, [pushed, 1]);
    } finally {
      soft.mockRestore();
    }
    expect(await adds()).toMatchObject({ 'Добавляют по кругу': 2 });
  });

  it('сотрудники поставщика не поднимают свой товар: покупки, избранное, просмотры, корзина', async () => {
    const own = await product('Свой', 20);
    const other = await product('Чужой', 30, { supplierId: b.supplierId });
    const { userId } = await prisma.supplierMember.findFirstOrThrow({ where: { supplierId: a.supplierId } });
    await sell(own, 20, { userId });
    await prisma.favorite.create({ data: { userId, productId: own.id } });
    const view = (who: Agent, p: P) => who.get(`/api/catalog/products/${p.slug}`).set('User-Agent', 'Mozilla/5.0 Chrome/130.0 Safari/537.36').expect(200);
    const toCart = (who: Agent) => who.put('/api/cart').set('Origin', ORIGIN).send({ lines: [own, other].map((p) => ({ variantId: p.variants[0].id, qty: 1 })) }).expect(200);
    await view(a.agent, own);
    await view(a.agent, other);
    await toCart(a.agent);
    const stats = async () => (await prisma.productDailyStat.findMany()).map((s) => [s.productId === own.id ? 'свой' : 'чужой', s.views, s.cartAdds]).sort();
    // Просмотр пишется в фоне
    await vi.waitFor(async () => expect(await stats()).toEqual([['чужой', 1, 1]]), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(await stats()).toEqual([['чужой', 1, 1]]);
    expect(await titles({ sort: 'popular' })).toEqual(['Чужой', 'Свой']);
    const buyer = await makeUser(app, 'buyer@example.ru');
    await view(buyer, own);
    await toCart(buyer);
    await vi.waitFor(async () => expect(await stats()).toEqual([['свой', 1, 1], ['чужой', 1, 2]]), { timeout: 3000 });
  });

  it('поиск: точный артикул, потом название, потом остальное; выбранная сортировка важнее', async () => {
    const byCategory = await product('Комплект «Премиум»', 1, { price: 1000 });
    await product('Костюм «Базис»', 30, { price: 3000, supplierId: b.supplierId });
    await product('Костюм «Ритм»', 20, { price: 2000, externalId: 'KT-700' });
    await sell(byCategory, 30);
    // Хит из раздела «Костюмы» — ниже товаров, у которых «костюм» в названии
    expect(await titles({ q: 'костюм' })).toEqual(['Костюм «Ритм»', 'Костюм «Базис»', 'Комплект «Премиум»']);
    expect(await titles({ q: 'kt-700' })).toEqual(['Костюм «Ритм»']);
    expect(await titles({ q: 'костюм', sort: 'price_asc' })).toEqual(['Комплект «Премиум»', 'Костюм «Ритм»', 'Костюм «Базис»']);
    expect(await titles({ q: 'костюм', sort: 'price_desc' })).toEqual(['Костюм «Базис»', 'Костюм «Ритм»', 'Комплект «Премиум»']);
    expect(await titles({ q: 'костюм', sort: 'popular' })).toEqual(['Комплект «Премиум»', 'Костюм «Ритм»', 'Костюм «Базис»']);
    expect(await titles({ q: 'костюм', sort: 'new' })).toEqual(['Комплект «Премиум»', 'Костюм «Ритм»', 'Костюм «Базис»']);
    // Незнакомая сортировка — «Рекомендуемые»
    expect(await titles({ q: 'костюм', sort: 'странно' })).toEqual(['Костюм «Ритм»', 'Костюм «Базис»', 'Комплект «Премиум»']);
  });
});
