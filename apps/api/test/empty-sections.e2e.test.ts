import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { menuSection } from '@aesculap/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RedisService } from '../src/common/redis.service';
import { ORIGIN, agent, bootApp, type Agent } from './helpers';
import { makeShop, type Shop } from './shop';

/** Раздел без товаров не показывается на сайте нигде, но открывается по прямому адресу; сотрудники и поставщик видят все разделы */
describe('пустые разделы каталога', () => {
  let app: INestApplication;
  let shop: Shop;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    app = await bootApp();
    shop = await makeShop(app);
    const { category } = shop.prisma;
    ids.parent = (await category.create({ data: { name: 'Верх-тест', slug: 'es-verh', position: 90 } })).id;
    ids.child = (await category.create({ data: { name: 'Верх-тест: футболки', slug: 'es-futbolki', parentId: ids.parent } })).id;
    ids.emptyChild = (await category.create({ data: { name: 'Верх-тест: жилеты', slug: 'es-zhilety', parentId: ids.parent } })).id;
    ids.empty = (await category.create({ data: { name: 'Накидки-тест', slug: 'es-nakidki', position: 91 } })).id;
  });
  afterAll(async () => {
    // Справочник общий для всех файлов с тестами: свои разделы убираем, а их товары — раньше разделов
    await shop.prisma.product.deleteMany({ where: { categoryId: { in: Object.values(ids) } } });
    await shop.prisma.category.deleteMany({ where: { id: { in: Object.values(ids) }, parentId: { not: null } } });
    await shop.prisma.category.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await app.close();
  });
  beforeEach(async () => {
    await shop.prisma.product.deleteMany({ where: { categoryId: { in: Object.values(ids) } } });
    await shop.prisma.platformSetting.deleteMany();
  });

  const get = async (path: string, who: Agent = agent(app)) => (await who.get(`/api${path}`).expect(200)).body;
  const goods = async (categoryId: string, title: string) => {
    const like = await shop.prisma.productVariant.findUniqueOrThrow({ where: { id: shop.va }, include: { product: true } });
    return shop.prisma.product.create({
      data: {
        supplierId: shop.supA.supplierId, brandId: like.product.brandId, categoryId, title, slug: `es-${randomUUID()}`, gender: 'unisex', moderationStatus: 'published', publishedAt: new Date(),
        variants: { create: [{ sku: `ES-${title}`, size: 'M', colorId: like.colorId, price: 100000, stock: 2 }] },
      },
      include: { variants: true },
    });
  };
  const menu = ['es-verh', 'es-zhilety', 'es-nakidki', 'es-net-takogo'].map((slug) => ({ label: slug, href: `/catalog/${slug}`, tone: '' as const }));
  const saveMenu = async (items: object[] = menu) => {
    const { settings } = await get('/admin/storefront', shop.admin);
    return (await shop.admin.put('/api/admin/storefront').set('Origin', ORIGIN).send({ ...settings, menu: items }).expect(200)).body;
  };
  /** Разделы теста, которые видит покупатель в каждом месте сайта */
  const shown = async () => {
    const own = (slugs: string[]) => slugs.filter((s) => s.startsWith('es-')).sort();
    const tree = (await get('/catalog/categories')) as { slug: string; children: { slug: string }[] }[];
    return {
      tree: own(tree.flatMap((c) => [c.slug, ...c.children.map((x) => x.slug)])),
      menu: own((await get('/catalog/menu')).map((m: { label: string }) => m.label)),
      sitemap: own((await get('/catalog/sitemap')).categories.map((c: { slug: string }) => c.slug)),
      search: own((await get(`/catalog/suggest?q=${encodeURIComponent('-тест')}`)).categories.map((c: { slug: string }) => c.slug)),
    };
  };
  const NOWHERE = { tree: [], menu: [], sitemap: [], search: [] };

  it('раздел виден, только если в нём или в его подразделе есть что купить', async () => {
    await saveMenu();
    expect(await shown()).toEqual(NOWHERE);

    const p = await goods(ids.child!, 'Футболка');
    const both = ['es-futbolki', 'es-verh'];
    // Товар только в подразделе: родитель показан вместе с ним, пустой сосед — нет
    expect(await shown()).toEqual({ tree: both, menu: ['es-verh'], sitemap: both, search: both });

    const variant = (data: object) => shop.prisma.productVariant.update({ where: { id: p.variants[0]!.id }, data });
    await variant({ stock: 0 });
    expect(await shown()).toEqual(NOWHERE);
    // Остаток есть, но весь занят заказами — купить нечего
    await variant({ stock: 2, reserved: 2 });
    expect(await shown()).toEqual(NOWHERE);
    await variant({ reserved: 0 });
    expect((await shown()).tree).toEqual(both);
    await shop.prisma.product.update({ where: { id: p.id }, data: { moderationStatus: 'hidden' } });
    expect(await shown()).toEqual(NOWHERE);
  });

  it('пункты меню на обычные страницы и на фильтры каталога не зависят от товаров', async () => {
    const items = [{ label: 'Журнал', href: '/journal', tone: '' }, { label: 'Скидки', href: '/catalog?sale=1', tone: 'sale' }, { label: 'Каталог', href: '/catalog', tone: '' }];
    await saveMenu([...items, menu[2]!]);
    expect(await get('/catalog/menu')).toEqual(items);
  });

  it('меню по умолчанию тоже без пустых разделов', async () => {
    const labels = (await get('/catalog/menu')).map((m: { label: string }) => m.label);
    // В магазине теста товары есть только в «Костюмах»
    expect(labels).toContain('Костюмы');
    expect(labels).not.toContain('Халаты');
    expect(labels).toContain('Поставщикам');
  });

  it('настройка меню не меняется, а редактор видит, какие разделы пусты', async () => {
    const saved = await saveMenu();
    const filled = (body: { sections: { slug: string; filled: boolean }[] }) => Object.fromEntries(body.sections.filter((s) => s.slug.startsWith('es-')).map((s) => [s.slug, s.filled]));
    expect(filled(saved)).toEqual({ 'es-verh': false, 'es-futbolki': false, 'es-zhilety': false, 'es-nakidki': false });
    await get('/catalog/menu');
    const now = await get('/admin/storefront', shop.admin);
    expect(now.settings.menu).toEqual(menu);

    // Появились товары — пункт возвращается на сайт сам
    await goods(ids.empty!, 'Накидка');
    expect((await get('/catalog/menu')).map((m: { label: string }) => m.label)).toEqual(['es-nakidki']);
    expect(filled(await get('/admin/storefront', shop.admin))).toMatchObject({ 'es-nakidki': true, 'es-verh': false });
  });

  it('поставщик и справочники админки видят все разделы', async () => {
    const all = Object.values(ids).sort();
    const own = (list: { id: string }[]) => list.map((c) => c.id).filter((id) => all.includes(id)).sort();
    expect(own((await get('/dictionaries', shop.supA.agent)).categories)).toEqual(all);
    expect(own((await get('/admin/dictionaries', shop.admin)).categories)).toEqual(all);
  });

  it('пустой раздел по прямому адресу открывается и отличается от «ничего не подошло под фильтры»', async () => {
    const category = async (slug: string, query = '') => {
      const { total, category: c } = await get(`/catalog/products?category=${slug}${query}`);
      return { total, name: c.name, empty: c.empty };
    };
    expect(await category('es-zhilety')).toEqual({ total: 0, name: 'Верх-тест: жилеты', empty: true });
    expect(await category('es-zhilety', '&size=M')).toMatchObject({ total: 0, empty: true });
    await goods(ids.child!, 'Футболка');
    expect(await category('es-verh')).toMatchObject({ total: 1, empty: false });
    expect(await category('es-verh', '&size=XXL')).toMatchObject({ total: 0, empty: false });
    expect(await category('es-zhilety')).toMatchObject({ empty: true });
    expect((await agent(app).get('/api/catalog/products?category=es-net-takogo')).status).toBe(404);
  });

  it('с кэшем: снятие с витрины видно сразу, раскупленный раздел пропадает не позже чем через минуту', async () => {
    process.env.CATALOG_CACHE = 'on';
    try {
      await saveMenu();
      const p = await goods(ids.child!, 'Футболка');
      // Раздел посчитан до появления товара: saveMenu уже спросил его
      const redis = app.get(RedisService).client;
      const cached = async () => redis.keys('catalog:*:sections');
      await redis.del(...(await cached()));
      expect((await shown()).menu).toEqual(['es-verh']);

      await shop.supA.agent.post(`/api/supplier/products/${p.id}/hide`).set('Origin', ORIGIN).expect(200);
      expect(await shown()).toEqual(NOWHERE);
      await shop.supA.agent.post(`/api/supplier/products/${p.id}/unhide`).set('Origin', ORIGIN).expect(200);
      expect((await shown()).menu).toEqual(['es-verh']);

      await shop.prisma.productVariant.updateMany({ where: { productId: p.id }, data: { stock: 0 } });
      for (const key of [...(await cached()), ...(await redis.keys('catalog:*:sitemap'))]) {
        const left = await redis.ttl(key);
        expect(left, key).toBeGreaterThan(0);
        expect(left, key).toBeLessThanOrEqual(60);
      }
      // Минута прошла
      await redis.del(...(await cached()));
      expect(await shown()).toEqual(NOWHERE);
    } finally {
      process.env.CATALOG_CACHE = 'off';
    }
  });

  it('раздел из ссылки пункта меню', () => {
    for (const [href, slug] of [
      ['/catalog/halaty', 'halaty'], ['/catalog/halaty/', 'halaty'], ['/catalog/halaty?sale=1', 'halaty'], ['/catalog/halaty#top', 'halaty'],
      ['/catalog', null], ['/catalog/', null], ['/catalog?category=halaty', null], ['/journal', null], ['/catalogue/halaty', null],
    ] as const) expect(menuSection(href), href).toBe(slug);
  });
});
