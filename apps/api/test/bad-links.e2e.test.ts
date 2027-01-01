import { cut } from '@aesculap/shared';
import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RedisService } from '../src/common/redis.service';
import { PartnerApiService } from '../src/partner/partner-api.service';
import { ORIGIN, agent, bootApp, type Agent } from './helpers';
import { makeShop, type Shop } from './shop';

const EMOJI = encodeURIComponent('🩺');
/** Значения уже закодированы для адреса: часть закодирована неверно намеренно */
const VALUES: Record<string, string> = {
  пусто: '', пробелы: '%20%20', 'оборванный процент': '%', 'неверный код': '%zz', 'обрывок UTF-8': '%E0%A4%A', 'половина эмодзи': '%ED%A0%BD', эмодзи: EMOJI,
  // Значения обрезаются на 60, 100 и 200 знаках: эмодзи на границе не должно остаться половиной
  'эмодзи на 60-м знаке': 'a'.repeat(59) + EMOJI, 'эмодзи на 100-м знаке': 'a'.repeat(99) + EMOJI, 'эмодзи на 200-м знаке': 'a'.repeat(199) + EMOJI,
  '10 000 букв': 'a'.repeat(10_000), '3000 слов': 'a+'.repeat(3000), '3000 значений': 'a,'.repeat(3000),
  'минус один': '-1', ноль: '0', дробь: '1.5', огромное: '9'.repeat(30), 'не число': 'NaN', бесконечность: '1e999', 'больше int4': '2147483648',
  'чужой uuid': '00000000-0000-0000-0000-000000000000', 'почти uuid': '0'.repeat(36), конструктор: 'constructor', прототип: '__proto__',
  кавычка: "'%3B%20DROP%20TABLE%20products%3B--", 'обратная черта': '%5C', 'квадратная скобка': '%5B', 'круглая скобка': '(', процент: '%25', подчёркивание: '_', звёздочки: '***',
  выражение: '(a%2B)%2B%24', 'вверх по папкам': '..%2F..%2F..%2Fetc%2Fpasswd',
};
/** Это не расшифровать: в пути такой адрес неверен целиком, в параметре Node оставляет знаки как есть */
const BROKEN = ['%', '%zz', '%E0%A4%A', '%ED%A0%BD'];

/**
 * Ссылки с испорченными параметрами: обрезанные при пересылке, склеенные, подобранные роботом. Ответ — 200 или 404, а 400 — только
 * там, где без параметра ответить нечего. Каждый 500 — сообщение администратору и экран ошибки у покупателя.
 */
describe('неверные параметры в адресе', () => {
  let app: INestApplication;
  let shop: Shop;
  let base: string;
  let slug: string;
  let n = 0;

  beforeAll(async () => {
    app = await bootApp();
    shop = await makeShop(app);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/`;
    slug = (await shop.prisma.product.findFirstOrThrow({ where: { title: 'Костюм' } })).slug;
  });
  afterAll(async () => {
    await app.close();
  });

  /** Каждый запрос — с нового адреса: иначе после предела запросов все ответы были бы 429, и сбой за ними не нашёлся бы */
  const get = (path: string) => {
    n++;
    return fetch(base + path, { headers: { 'X-Forwarded-For': `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}` } });
  };
  /** Ответы, которых не ждали: «адрес → код» */
  async function odd(urls: string[], ok: (status: number, url: string) => boolean) {
    const bad: string[] = [];
    for (let i = 0; i < urls.length; i += 20) {
      await Promise.all(urls.slice(i, i + 20).map(async (u) => {
        const res = await get(u);
        await res.arrayBuffer();
        if (!ok(res.status, u)) bad.push(`${u.slice(0, 150)} → ${res.status}`);
      }));
    }
    return bad;
  }

  it('параметры всех публичных адресов: 200 или 404', async () => {
    const PARAMS: Record<string, string[]> = {
      'catalog/products': ['category', 'q', 'gender', 'size', 'color', 'brand', 'specialty', 'height', 'priceFrom', 'priceTo', 'sale', 'fit', 'sort', 'page', 'perPage'],
      'catalog/suggest': ['q'], 'catalog/variants': ['ids'], 'catalog/favorites': ['ids'],
      [`catalog/products/${slug}`]: ['utm_source'], [`catalog/products/${slug}/reviews`]: ['page'], [`catalog/products/${slug}/delivery`]: ['variantId', 'cityCode', 'city', 'picked'],
      'catalog/home': ['utm_source'], 'catalog/menu': ['utm_source'], 'catalog/categories': ['utm_source'], 'catalog/sitemap': ['utm_source'],
      journal: ['utm_source'], dictionaries: ['utm_source'], 'promotions/active': ['utm_source'], 'public-config': ['utm_source'],
      'delivery/config': ['utm_source'], 'delivery/cities': ['q'], 'delivery/address-suggest': ['q', 'city'], 'premium/contact-options': ['utm_source'], 'auth/captcha-config': ['utm_source'],
    };
    const urls = Object.entries(PARAMS).flatMap(([path, names]) => names.flatMap((name) => Object.values(VALUES).flatMap((v) => [`${path}?${name}=${v}`, `${path}?${name}[a]=${v}`, `${path}?${name}=x&${name}=${v}`])));
    expect(await odd(urls, (s) => s === 200 || s === 404)).toEqual([]);
  }, 180_000);

  it('код города для списка пунктов обязателен: неверный — 400', async () => {
    expect(await odd(['delivery/points', ...Object.values(VALUES).map((v) => `delivery/points?cityCode=${v}`)], (s) => s === 400)).toEqual([]);
    expect((await get('delivery/points?cityCode=44&cityCode=x')).status).toBe(200);
  });

  it('испорченные адреса товара, материала, документа и файла: 404', async () => {
    const PATHS = ['catalog/products/*', 'catalog/products/*/reviews', 'catalog/products/*/delivery', 'journal/articles/*', 'journal/collections/*', 'legal/*', 'files/*', 'files/products/*.webp', 'payments/test/*'];
    const ok = ['', '%20%20', ...BROKEN];
    const urls = PATHS.flatMap((p) => Object.values(VALUES).filter((v) => !ok.includes(v)).map((v) => p.replace('*', v)));
    expect(await odd(urls, (s) => s === 404)).toEqual([]);
    expect(await odd(PATHS.flatMap((p) => BROKEN.map((v) => p.replace('*', v))), (s) => s === 400 || s === 404)).toEqual([]);
    // Нулевой символ база не хранит: такой адрес неверен целиком, где бы он ни стоял
    expect(await odd([...PATHS.map((p) => p.replace('*', '%00')), 'catalog/products?q=%00', 'catalog/home?utm_source=%00'], (s) => s === 400)).toEqual([]);
  });

  it('повтор параметра — первое значение, незнакомое значение списка — как без фильтра', async () => {
    const total = async (q: string) => ((await (await get(`catalog/products?${q}`)).json()) as { total: number }).total;
    expect(await total('q=халат&q=костюм')).toBe(1);
    expect(await total('gender=wrong&sort=wrong&color=wrong&priceFrom=wrong')).toBe(2);
    const list = async (a: Agent, path: string) => {
      const res = await a.get(`/api/${path}`);
      expect(res.status, path).toBe(200);
      return res.body as { total: number; items: unknown[] };
    };
    expect((await list(shop.supA.agent, 'supplier/products?status=wrong&q=костюм&q=халат')).total).toBe(1);
    expect((await list(shop.supA.agent, 'supplier/products?status=draft')).total).toBe(0);
    await shop.paid();
    expect((await list(shop.supA.agent, 'supplier/orders?status=wrong')).items).toHaveLength(1);
    expect((await list(shop.supA.agent, 'supplier/orders?status=packed')).items).toHaveLength(0);
  });

  it('закрытые разделы: неверный параметр — не сбой', async () => {
    const LISTS: [Agent, string[]][] = [
      [shop.admin, [
        'admin/orders?q=*', 'admin/orders?status=*', 'admin/orders?supplier=*', 'admin/orders/*', 'admin/orders/reconcile?from=*', 'admin/orders/reconcile?to=*', 'admin/system/audit?before=*', 'admin/system/audit?actor=*',
        'admin/applications?status=*', 'admin/moderation?q=*', 'admin/moderation?wait=*', 'admin/premium?status=*', 'admin/premium/*', 'admin/users?q=*', 'admin/reviews?status=*', 'admin/search/empty?q=*', 'admin/search/empty?days=*',
        'admin/storefront/products?q=*', 'admin/suppliers?q=*', 'admin/suppliers?filter=*', 'admin/suppliers/*', 'admin/stylist?status=*', 'admin/content?q=*', 'admin/content/*/*', 'admin/legal/*', 'admin/promotions/applications?status=*',
      ]],
      [shop.supA.agent, [
        'supplier/orders?q=*', 'supplier/orders?status=*', 'supplier/orders/*', 'supplier/payouts?from=*', 'supplier/payouts?to=*', 'supplier/payouts/report?month=*', 'supplier/products?q=*', 'supplier/products?status=*', 'supplier/products?page=*',
        'supplier/products/*', 'supplier/analytics?days=*', 'supplier/promotions/*', 'supplier/content/articles/*', 'supplier/import/*',
      ]],
      [shop.buyer, ['orders/*', 'me/capsule?variant=*', 'me/capsule/*/top/alternatives', 'me/capsule/1/*/alternatives', 'me/photos/*', 'me/restock/product/*', 'me/reviews/product/*']],
    ];
    const some = ['эмодзи на 100-м знаке', 'неверный код', 'бесконечность', 'больше int4', 'чужой uuid', 'конструктор', 'кавычка', 'обратная черта'].map((k) => VALUES[k]);
    const bad: string[] = [];
    for (const [who, paths] of LISTS)
      for (const p of paths) {
        const [, name] = /\?(\w+)=/.exec(p) ?? [];
        for (const v of [...some, ...(name ? [`x&${name}=y`] : [])]) {
          const u = p.replaceAll('*', v);
          const { status } = await who.get(`/api/${u}`);
          if (status >= 500) bad.push(`${u} → ${status}`);
        }
      }
    expect(bad).toEqual([]);
  }, 120_000);

  it('сверка с платёжкой: дата, которой нет в календаре магазина, — 400', async () => {
    const day = async (q: string) => (await shop.admin.get(`/api/admin/orders/reconcile?${q}`)).status;
    for (const v of ['0000-01', '0001-01-01', '-271822-01-01', '%2B275760-01-01', '%2B012000-01-01', '3', 'вчера']) {
      const d = v === 'вчера' ? encodeURIComponent(v) : v;
      expect([await day(`to=${d}`), await day(`from=${d}`)], v).toEqual([400, 400]);
    }
    expect([await day(''), await day('from=2026-12-01&to=2027-01-01')]).toEqual([200, 200]);
  });

  it('повтор параметра со значением по умолчанию — тоже первое значение', async () => {
    const body = async (a: Agent, path: string) => (await a.get(`/api/${path}`).expect(200)).body;
    const emails = (rows: { email: string }[]) => rows.map((u) => u.email);
    expect(emails(await body(shop.admin, 'admin/users?q=buyer&q=zzz'))).toEqual(['buyer@example.ru']);
    expect((await body(shop.admin, 'admin/storefront/products?q=костюм&q=zzz')).map((p: { title: string }) => p.title)).toEqual(['Костюм']);
    const { id: productId } = await shop.prisma.product.findUniqueOrThrow({ where: { slug } });
    const { id: userId } = await shop.prisma.user.findUniqueOrThrow({ where: { email: 'buyer@example.ru' } });
    await shop.prisma.review.create({ data: { productId, userId, authorName: 'Елена', rating: 5, fit: 'true_to_size', text: 'Хороший костюм', status: 'approved' } });
    expect((await body(shop.admin, 'admin/reviews?status=approved&status=pending')).items).toHaveLength(1);
    expect((await body(shop.buyer, `catalog/favorites?ids=${productId}&ids=x`)).items).toHaveLength(1);

    const { key } = (await shop.supA.agent.post('/api/supplier/api-keys').set('Origin', ORIGIN).send({ name: 'склад' }).expect(201)).body as { key: string };
    await shop.paid();
    const orders = (q: string) => agent(app).get(`/api/partner/v1/orders?${q}`).set('Authorization', `Bearer ${key}`);
    expect((await orders('status=new&status=x').expect(200)).body).toEqual((await orders('status=new').expect(200)).body);
    // Сколько строк просить у базы: целое от 1 до 100, что бы ни написали
    const asked = vi.spyOn(app.get(PartnerApiService), 'listOrders');
    for (const limit of ['1.5', '0.5', '1&limit=x', '0', '-1', '1e999', 'x']) expect((await orders(`limit=${limit}`)).status, limit).toBe(200);
    expect(asked.mock.calls.map(([, , n]) => n)).toEqual([1, 1, 1, 100, 1, 100, 100]);
    asked.mockRestore();
  });

  it('обрезка не оставляет половину эмодзи', () => {
    expect(cut('a🩺', 2)).toBe('a');
    expect(cut('a🩺', 3)).toBe('a🩺');
    expect(cut('🩺🩺', 3)).toBe('🩺');
    expect(cut('обычный текст', 7)).toBe('обычный');
  });

  it('половина эмодзи и нулевой символ в теле запроса — 400, а целый эмодзи сохраняется', async () => {
    const save = (name: string) => shop.buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ name });
    for (const bad of ['Анна \ud83d', '\ude42 Анна', 'Анна\0']) {
      const res = await save(bad);
      expect([res.status, res.body.message], JSON.stringify(bad)).toEqual([400, 'Недопустимый символ в тексте']);
    }
    expect((await save('Анна 🩺')).body.name).toBe('Анна 🩺');
    // Уведомление платёжки проверяет тело само. Остальное в нём как прежде: незнакомый платёж принимаем и записываем
    const hook = async (event: unknown, object: unknown) => (await agent(app).post('/api/payments/webhook').send({ type: 'notification', event, object })).status;
    for (const bad of ['x\0', 'x\ud83d']) {
      expect([await hook(`payment.${bad}`, { id: 'p-1' }), await hook('payment.succeeded', { id: bad }), await hook('payment.succeeded', { id: 'p-1', payment_id: bad }), await hook('refund.succeeded', { id: bad })], JSON.stringify(bad)).toEqual([400, 400, 400, 400]);
    }
    expect([await hook(5, { id: 'p-1' }), await hook('', { id: 'p-1' }), await hook('payment.succeeded', null), await hook('payment.succeeded', { id: 5 })]).toEqual([400, 400, 400, 400]);
    expect(await shop.prisma.webhookEvent.count({ where: { objectId: { startsWith: 'p-1' } } })).toBe(0);
    expect(await hook('deal.closed', { id: 'd-1' })).toBe(200);
    expect(await shop.prisma.webhookEvent.count({ where: { objectId: 'd-1' } })).toBe(1);
    // Плохой символ в остальных полях и даже в имени поля уведомление не отменяет: записываем только событие и номер
    expect(await hook('deal.closed', { id: 'd-2', description: 'платёж\0', 'ключ\ud83d': 1 })).toBe(200);
    expect((await shop.prisma.webhookEvent.findFirstOrThrow({ where: { objectId: 'd-2' } })).payload).toEqual({ event: 'deal.closed', object: { id: 'd-2' } });
  });

  it('десятки значений, длинный запрос и огромный номер страницы — без секунд ожидания', async () => {
    const list = (name: string, make: (i: number) => string) => Array.from({ length: 50 }, (_, i) => `${name}=${make(i)}`).join('&');
    const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const words = encodeURIComponent('кастюм хирруг халлат бруки сабло шапчка ботнки рубшка');
    const urls = [
      [list('size', (i) => `S${i}`), list('brand', (i) => `brand-${i}`), list('height', (i) => `1${i}`), list('color', uuid), list('specialty', uuid), `q=${words}`, 'sort=price_asc'].join('&'),
      `q=${words}&page=999999999999`, `size=${'a,'.repeat(3000)}`, `q=${'%20'.repeat(3000)}a`,
    ];
    for (const u of urls) {
      // Берём лучшее из трёх: соседние процессы на той же машине не должны решать за нас
      const times: number[] = [];
      for (let i = 0; i < 3; i++) {
        const started = Date.now();
        expect((await get(`catalog/products?${u}`)).status, u.slice(0, 80)).toBe(200);
        times.push(Date.now() - started);
      }
      expect(Math.min(...times), u.slice(0, 80)).toBeLessThan(1500);
    }
    const page = (await (await get(`catalog/products/${slug}/reviews?page=999999999999`)).json()) as { page: number };
    expect(page.page).toBe(1);
  });

  it('метки рекламы и посторонние параметры не создают новых записей кэша', async () => {
    const redis = app.get(RedisService).client;
    const keys = async () => [...(await redis.keys('catalog:v*')), ...(await redis.keys('dlv:*'))].sort();
    const PATHS = [
      'catalog/home?', 'catalog/menu?', 'catalog/products?category=kostyumy&size=M', 'catalog/products?q=костюм', 'catalog/suggest?q=костюм',
      `catalog/products/${slug}?`, `catalog/products/${slug}/reviews?page=1`, `catalog/products/${slug}/delivery?cityCode=424&city=Казань&picked=1`, 'delivery/cities?q=каз', 'delivery/points?cityCode=424',
    ];
    process.env.CATALOG_CACHE = 'on';
    try {
      expect(await odd(PATHS, (s) => s === 200)).toEqual([]);
      const before = await keys();
      expect(before.length).toBeGreaterThan(8);
      const marks = ['utm_source=ya', 'utm_source=vk&utm_campaign=a', 'yclid=123', 'gclid=7', 'from=mail', 'x[y]=1', '__proto__=1', 'sort=wrong'];
      expect(await odd(PATHS.flatMap((p) => marks.map((m) => `${p}&${m}`)), (s) => s === 200)).toEqual([]);
      expect(await keys()).toEqual(before);
    } finally {
      process.env.CATALOG_CACHE = 'off';
    }
  });
});
