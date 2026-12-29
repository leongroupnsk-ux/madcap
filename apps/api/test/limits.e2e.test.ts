import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/common/prisma.service';
import { RedisService } from '../src/common/redis.service';
import { ORIGIN, agent, bootApp, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

/**
 * Запрос посетителя с любыми значениями не должен занимать сервер или заканчиваться ответом 500:
 * каждый 500 — сообщение администратору, а долгий расчёт в единственном процессе API останавливает сайт для всех.
 */
describe('пределы запросов посетителя', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let buyer: Agent;
  const anon = () => agent(app);

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
  });
  beforeEach(async () => {
    await resetDb(app);
    const redis = app.get(RedisService).client;
    const keys = await redis.keys('rl:*');
    if (keys.length) await redis.del(...keys);
    buyer = await makeUser(app, 'buyer@example.ru');
  });
  afterAll(async () => {
    await app.close();
  });

  async function products(n: number) {
    const admin = await makeUser(app, 'admin@example.ru', 'admin');
    const { supplierId } = await makeSupplier(app, admin, 'owner@sup.ru', '7707083893');
    await prisma.supplier.update({ where: { id: supplierId }, data: { payoutStatus: 'active' } });
    const cat = await prisma.category.findUniqueOrThrow({ where: { slug: 'kostyumy' } });
    const color = await prisma.color.findFirstOrThrow();
    const brand = await prisma.brand.create({ data: { name: 'МедТекс', slug: 'medteks' } });
    for (let i = 0; i < n; i++) {
      await prisma.product.create({
        data: {
          supplierId, brandId: brand.id, categoryId: cat.id, title: `Костюм ${i}`, slug: `kostyum-${i}`, gender: 'unisex', moderationStatus: 'published', publishedAt: new Date(), description: '',
          variants: { create: [{ sku: `S-${i}`, size: 'M', colorId: color.id, price: 100_00 + i, stock: 1 }] },
        },
      });
    }
  }

  it('страницы каталога: размер — целое от 1 до 60, что бы ни пришло', async () => {
    await products(3);
    const get = async (q: string) => (await anon().get(`/api/catalog/products?${q}`)).body as { perPage: number; pages: number; page: number; items: unknown[] };
    for (const v of ['0.0001', '-1', '0', 'abc', 'NaN', '-Infinity', '']) expect(await get(`perPage=${v}`), v).toMatchObject({ perPage: 30, pages: 1, page: 1 });
    for (const v of ['1000', 'Infinity', '1e9']) expect((await get(`perPage=${v}`)).perPage, v).toBe(60);
    expect(await get('perPage=2.9&page=2')).toMatchObject({ perPage: 2, pages: 2, page: 2 });
    expect((await get('perPage=2&page=-5')).page).toBe(1);
    expect((await get('perPage=2&page=99999999999')).page).toBe(2);
    expect((await get('perPage=0.0001&page=10000')).items).toHaveLength(3);
  });

  it('посторонние параметры не создают новых записей кэша', async () => {
    const redis = app.get(RedisService).client;
    const lists = async () => (await redis.keys('catalog:*:list:*')).length;
    process.env.CATALOG_CACHE = 'on';
    try {
      await anon().get('/api/catalog/products?size=M');
      const before = await lists();
      expect(before).toBeGreaterThan(0);
      for (const q of ['utm_source=a', 'utm_source=b', 'yclid=1', 'page=2', 'perPage=10', 'fit=1', 'sort=странно']) await anon().get(`/api/catalog/products?size=M&${q}`);
      expect(await lists()).toBe(before);
    } finally {
      process.env.CATALOG_CACHE = 'off';
    }
  });

  it('странные значения — ответ 200 или 400–404, но не 500', async () => {
    await products(1);
    const id = randomUUID();
    const urls = [
      'catalog/products?q=a&q=b', 'catalog/products?q[a]=b', 'catalog/products?category=kostyumy&category=halaty', 'catalog/products?color=abc', 'catalog/products?specialty=abc',
      'catalog/products?priceFrom=1e30', 'catalog/products?priceFrom=0.001&priceTo=99999999999', 'catalog/products?size[x][y]=1',
      'catalog/products?q=%00', 'catalog/products?brand=%00', 'catalog/products/%00', 'catalog/products/%00/reviews', 'catalog/products/%00/delivery',
      'journal/articles/%00', 'journal/collections/%00', 'files/%00', 'catalog/suggest?q=%00%00', 'catalog/suggest?q=a&q=b', 'catalog/suggest',
      `catalog/variants?ids=${'-'.repeat(36)}`, `catalog/variants?ids=${id}&ids=${id}`, 'delivery/points?cityCode=99999999999', 'delivery/points?cityCode=abc', 'delivery/cities?q=a&q=b',
      'catalog/products/kostyum-0/reviews?page=abc', 'catalog/products/kostyum-0/reviews?page=-1', 'catalog/products/kostyum-0/reviews?page=1e30', 'catalog/products/kostyum-0/delivery?variantId=------------------------------------',
    ];
    for (const u of urls) expect((await anon().get(`/api/${u}`)).status, u).toBeLessThan(500);
    expect((await anon().get('/api/catalog/products?q=костюм&q=b')).status).toBe(200);
  });

  it('cookie сессии с объектом вместо токена — просто гость', async () => {
    for (const sid of ['j:{"a":1}', 'j:[1]', 'j:null']) {
      const cookie = `sid=${encodeURIComponent(sid)}`;
      expect((await anon().get('/api/auth/me').set('Cookie', cookie)).status, sid).toBe(401);
      expect((await anon().post('/api/auth/logout').set('Origin', ORIGIN).set('Cookie', cookie)).status, sid).toBeLessThan(500);
    }
  });

  it('нулевой символ в тексте формы — 400', async () => {
    const res = await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ name: 'Анна\u0000' });
    expect(res.status).toBe(400);
  });

  it('тысячи вложенных массивов в лишнем поле — не 500', async () => {
    const body = `{"email":"a@example.ru","password":"x","z":${'['.repeat(20_000)}${']'.repeat(20_000)}}`;
    expect((await anon().post('/api/auth/login').set('Origin', ORIGIN).set('Content-Type', 'application/json').send(body)).status).toBeLessThan(500);
  });

  it('форма с файлом: лишние поля, длинные значения и имена-массивы отклоняются сразу', async () => {
    const post = () => buyer.post('/api/me/photos').set('Origin', ORIGIN);
    const started = Date.now();
    // Такой индекс без предела разворачивался в массив и занимал процесс на секунды, а наибольший — больше минуты
    expect((await post().field('a[200000000]', '1').field('a[x]', '1')).status).toBe(400);
    expect(Date.now() - started).toBeLessThan(1000);
    let many = post();
    for (let i = 0; i < 20; i++) many = many.field(`f${i}`, 'x');
    expect((await many).status).toBe(400);
    expect((await post().field('angle', 'x'.repeat(100_000))).status).toBe(400);
  });

  it('фото: огромное разрешение отклоняется по заголовку файла, обычное проходит', async () => {
    await buyer.post('/api/me/consents').set('Origin', ORIGIN).send({ type: 'photos', granted: true });
    const post = (data: Buffer, name: string) => buyer.post('/api/me/photos').set('Origin', ORIGIN).attach('file', data, name).field('angle', 'front');
    const flat = (side: number) => sharp({ create: { width: side, height: side, channels: 3, background: '#888' } });
    // Одноцветная картинка 9000×9000 (81 Мп) — файл в сотни килобайт
    const bomb = await post(await flat(9000).png({ compressionLevel: 9 }).toBuffer(), 'a.png');
    expect(bomb.status).toBe(400);
    expect(bomb.body.message).toContain('81 Мп');
    expect((await post(Buffer.from('не картинка'), 'c.jpg')).body.message).toBe('Файл не похож на фото');
    // SVG под видом JPEG: рисунок из фильтров считался бы минутами, а вложенная в него картинка обходит предел разрешения
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="8000" height="8000"><filter id="f">${'<feTurbulence baseFrequency="0.9" numOctaves="9"/>'.repeat(40)}</filter><rect width="8000" height="8000" filter="url(#f)"/></svg>`;
    const started = Date.now();
    const drawn = await buyer.post('/api/me/photos').set('Origin', ORIGIN).attach('file', Buffer.from(svg), { filename: 'd.jpg', contentType: 'image/jpeg' }).field('angle', 'front');
    expect([drawn.status, drawn.body.message]).toEqual([400, 'Файл не похож на фото']);
    expect(Date.now() - started).toBeLessThan(2000);
    const ok = await Promise.all([1, 2, 3, 4].map(() => post(PHOTO, 'b.jpg')));
    expect(ok.map((r) => r.status)).toEqual([201, 201, 201, 201]);
  });
  let PHOTO: Buffer;
  beforeAll(async () => {
    PHOTO = await sharp({ create: { width: 1200, height: 1600, channels: 3, background: '#4a6' } }).jpeg().toBuffer();
  });

  it('одновременные первые запросы профиля после регистрации не мешают друг другу', async () => {
    for (let round = 0; round < 5; round++) {
      const user = await makeUser(app, `race${round}@example.ru`);
      const res = await Promise.all(Array.from({ length: 8 }, () => user.get('/api/me/profile')));
      expect(res.map((r) => r.status)).toEqual(Array(8).fill(200));
    }
  });

  it('удаление аккаунта: перебор пароля ограничен', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await buyer.post('/api/me/delete').set('Origin', ORIGIN).send({ password: `wrong-${i}` })).status);
    expect(codes.slice(0, 5)).not.toContain(429);
    expect(codes.slice(5)).toEqual([429, 429]);
  });
});
