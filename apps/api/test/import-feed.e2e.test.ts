import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobsService } from '../src/common/jobs.service';
import { MediaService } from '../src/products/media.service';
import { PrismaService } from '../src/common/prisma.service';
import { ImportService } from '../src/import/import.service';
import { ORIGIN, bootApp, dictionaries, fileServer, jpeg, mails, makeSupplier, makeUser, resetDb, type Agent } from './helpers';
import { win1251 } from './feeds';

type Offer = { sku: string; model?: string; name?: string; size?: string; height?: string; color?: string; count?: number; category?: number; price?: number; photos?: string[] };

/** Г2–Г7: справочники, неполный фид, прерванный импорт, отчёт, кодировка, фото */
describe('импорт: фид поставщика', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let server: Awaited<ReturnType<typeof fileServer>>;
  let sup: Agent;
  let supplierId: string;
  let admin: Agent;
  let feed: string | Buffer = '';
  const slow = new Map<string, number>();

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
    const photo = (n: number) => async () => {
      await new Promise((r) => setTimeout(r, slow.get(`/${n}.jpg`) ?? 0));
      return { type: 'image/jpeg', body: await jpeg(n) };
    };
    server = await fileServer({ '/feed.xml': async () => ({ type: 'application/xml', body: feed }), '/1.jpg': photo(1), '/2.jpg': photo(2), '/3.jpg': photo(3) });
  });
  afterAll(async () => {
    await server.close();
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    slow.clear();
    admin = await makeUser(app, 'admin@example.ru', 'admin');
    ({ agent: sup, supplierId } = await makeSupplier(app, admin, 'owner@sup.ru', '7707083893'));
  });

  const xml = (offers: Offer[], head = '<?xml version="1.0"?>') =>
    `${head}<yml_catalog><shop><categories><category id="1">Халаты</category><category id="2">Костюмы</category><category id="3">Инструменты</category></categories><offers>` +
    offers
      .map((o) => `<offer id="${o.sku}" group_id="${o.model ?? o.sku}"><name>${o.name ?? 'Халат «Доктор»'}</name><vendor>Форма</vendor><price>${o.price ?? 3000}</price><categoryId>${o.category ?? 1}</categoryId>` +
        `<param name="Размер">${o.size ?? 'M'}</param>${o.height ? `<param name="Рост">${o.height}</param>` : ''}<param name="Цвет">${o.color ?? 'Белый'}</param><count>${o.count ?? 5}</count><weight>0.5</weight><dimensions>30/25/5</dimensions>${(o.photos ?? []).map((p) => `<picture>${server.base}${p}</picture>`).join('')}</offer>`)
      .join('') + '</offers></shop></yml_catalog>';
  const sync = async (offers: Offer[] | Buffer) => {
    feed = Buffer.isBuffer(offers) ? offers : xml(offers);
    const has = (await prisma.supplier.findUniqueOrThrow({ where: { id: supplierId } })).ymlFeedUrl;
    const r = has ? await app.get(ImportService).syncFeed(supplierId) : (await sup.put('/api/supplier/import/feed').set('Origin', ORIGIN).send({ url: `${server.base}/feed.xml` })).body;
    return (await sup.get(`/api/supplier/import/${r.id}`)).body;
  };
  const inStock = () => prisma.productVariant.count({ where: { available: { gt: 0 } } });
  const notes = async (title: RegExp) => (await prisma.notification.findMany()).filter((n) => title.test(n.title)).length;
  const csv = async (id: string, kind: 'errors' | 'report') => (await sup.get(`/api/supplier/import/${id}/${kind}.csv`).expect(200)).text;

  it('фид из 5 товаров вместо 400 ничего не меняет, поставщик уведомлён один раз', async () => {
    const full: Offer[] = Array.from({ length: 400 }, (_, i) => ({ sku: `S-${i}`, model: `M-${Math.floor(i / 4)}`, size: ['S', 'M', 'L', 'XL'][i % 4] }));
    expect(await sync(full)).toMatchObject({ status: 'applied', errorRows: 0 });
    expect(await inStock()).toBe(400);

    const cut = await sync(full.slice(0, 5).map((o) => ({ ...o, price: 1000, count: 99 })));
    expect(cut).toMatchObject({ status: 'checked', holdReason: expect.stringMatching(/нет 395 из 400 вещей/) });
    expect(await inStock()).toBe(400);
    expect(await prisma.productVariant.count({ where: { OR: [{ price: 100000 }, { stock: 99 }] } })).toBe(0);
    await sync(full.slice(0, 5));
    expect(await notes(/Фид неполный/)).toBe(1);
    expect(mails(app).filter((m) => m.to === 'owner@sup.ru' && m.subject.includes('Фид неполный'))).toHaveLength(1);
    // Старую выгрузку применить нельзя: пока её смотрели, пришла новая
    expect((await sup.post(`/api/supplier/import/${cut.id}/apply`).set('Origin', ORIGIN)).status).toBe(400);

    // Полный фид загружается сам; 30% — ещё не «пропало», больше — уже да
    expect(await sync(full.map((o) => ({ ...o, count: 7 })))).toMatchObject({ status: 'applied', holdReason: null });
    expect(await sync(full.slice(0, 280))).toMatchObject({ status: 'applied' });
    expect(await inStock()).toBe(280);
    const less = await sync(full.slice(0, 190));
    expect(less.status).toBe('checked');
    // Товаров действительно стало меньше — решает поставщик
    await sup.post(`/api/supplier/import/${less.id}/apply`).set('Origin', ORIGIN).expect(200);
    expect(await inStock()).toBe(190);
  });

  it('строки с ошибками не считаются пропавшими: вещь остаётся, остаток из строки берётся', async () => {
    await sync(['A', 'B', 'C', 'D'].map((sku) => ({ sku })));
    const job = await sync([{ sku: 'A', count: 9 }, { sku: 'B', color: 'леопард', count: 3 }, { sku: 'C', color: 'леопард', count: 0 }, { sku: 'D', price: 0 }]);
    expect(job).toMatchObject({ status: 'applied', errorRows: 3, holdReason: null });
    const stock = Object.fromEntries((await prisma.productVariant.findMany()).map((v) => [v.sku, v.stock]));
    expect(stock).toEqual({ A: 9, B: 3, C: 0, D: 5 });
    // О тех же ошибках в следующем синке не напоминаем, о новых — да
    expect(await notes(/есть строки с ошибками/)).toBe(1);
    await sync([{ sku: 'A' }, { sku: 'B', color: 'леопард' }, { sku: 'C', color: 'леопард' }, { sku: 'D', price: 0 }]);
    expect(await notes(/есть строки с ошибками/)).toBe(1);
    await sync([{ sku: 'A' }, { sku: 'B', color: 'зебра' }, { sku: 'C' }, { sku: 'D' }]);
    expect(await notes(/есть строки с ошибками/)).toBe(2);
  });

  it('300 ошибок из 1 200 строк есть в файле отчёта и видны в кабинете', async () => {
    const job = await sync(Array.from({ length: 1200 }, (_, i) => ({ sku: `S-${i}`, model: `M-${Math.floor(i / 10)}`, size: ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', '4XL', '5XL'][i % 10], color: i % 4 ? 'Белый' : i % 8 ? 'леопард' : '=зебра', category: i === 1 ? 3 : 1, name: i === 1 ? 'Пинцет' : undefined })));
    expect(job).toMatchObject({ status: 'applied', totalRows: 1200, errorRows: 301 });
    expect(job.errors).toHaveLength(200);
    expect(job.summary.slice(0, 3).map((s: { count: number; message: string; label: string }) => [s.count, s.label, s.message])).toEqual([
      [150, 'Цвет', 'цвета «=зебра» нет в справочнике'], [150, 'Цвет', 'цвета «леопард» нет в справочнике'], [1, 'Категория', 'категории «Инструменты» нет в справочнике'],
    ]);
    expect(job.unknown.map((u: { kind: string; label: string; count: number }) => [u.kind, u.label, u.count])).toEqual([['color', '=зебра', 150], ['color', 'леопард', 150], ['category', 'Инструменты', 1]]);
    const errors = (await csv(job.id, 'errors')).split('\r\n');
    expect(errors).toHaveLength(302);
    expect(errors[1]).toBe('"1";"M-0";"S-0";"Халат «Доктор»";"Не загружена";"Цвет";"цвета «=зебра» нет в справочнике"');
    const all = (await csv(job.id, 'report')).split('\r\n');
    expect(all).toHaveLength(1201);
    expect(all.filter((l) => l.includes('"Загружена"'))).toHaveLength(899);

    // В списке — без тяжёлых полей; чужой отчёт не открыть
    const list = (await sup.get('/api/supplier/import')).body;
    expect(Object.keys(list[0])).not.toContain('report');
    expect(list[0].errors).toHaveLength(3);
    const admin = await makeUser(app, 'admin2@example.ru', 'admin');
    const b = await makeSupplier(app, admin, 'b@sup.ru', '7736050003');
    expect((await b.agent.get(`/api/supplier/import/${job.id}/report.csv`)).status).toBe(404);
  });

  it('поставщик сопоставляет незнакомые значения — фид проверяется заново и проходит', async () => {
    const { categories, colors } = await dictionaries(sup);
    const white = colors.find((c) => c.name === 'Белый')!;
    const suits = categories.find((c) => c.name === 'Костюмы')!;
    const offers: Offer[] = [{ sku: 'A', color: 'Снег' }, { sku: 'B', size: 'пятый' }, { sku: 'C', category: 3, name: 'Модель 7' }, { sku: 'D' }];
    const job = await sync(offers);
    expect(job.unknown).toHaveLength(3);
    const save = (items: object[], jobId: string | null = job.id) => sup.put('/api/supplier/import/mappings').set('Origin', ORIGIN).send({ items, jobId });
    expect((await save([{ kind: 'color', label: 'Снег' }])).body.message).toMatch(/выберите цвет/);
    expect((await save([{ kind: 'size', label: 'пятый', value: 'огромный' }])).body.message).toMatch(/размера «огромный» нет в справочнике. Подойдут L, 48/);
    expect((await save([{ kind: 'color', label: 'Снег', colorId: suits.id }])).status).toBe(400);
    const res = await save([{ kind: 'color', label: 'Снег', colorId: white.id }, { kind: 'size', label: 'пятый', value: 'XL' }, { kind: 'category', label: 'Инструменты', categoryId: suits.id }]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.job).toMatchObject({ status: 'applied', errorRows: 0 });
    expect(res.body.mappings.map((m: { label: string; target: string }) => [m.label, m.target]).sort()).toEqual([['Инструменты', 'Костюмы'], ['Снег', 'Белый'], ['пятый', 'XL']]);
    expect(await prisma.productVariant.findFirstOrThrow({ where: { sku: 'B' } })).toMatchObject({ size: 'XL', supplierSize: 'пятый' });

    // «Не загружать» — вещь снимается с продажи и не считается пропавшей
    await save([{ kind: 'category', label: 'Инструменты', skip: true }]);
    const last = (await sup.get('/api/supplier/import')).body[0];
    expect(last).toMatchObject({ status: 'applied', errorRows: 0, skippedRows: 1 });
    expect((await prisma.productVariant.findFirstOrThrow({ where: { sku: 'C' } })).stock).toBe(0);
    const id = res.body.mappings.find((m: { label: string }) => m.label === 'Снег').id;
    expect((await sup.delete(`/api/supplier/import/mappings/${id}`).set('Origin', ORIGIN)).body).toHaveLength(2);
  });

  it('соответствие размера — для своего вида вещей: «38» у халата и у сабо разные', async () => {
    await prisma.category.upsert({ where: { slug: 'obuv' }, update: { slot: 'shoes' }, create: { name: 'Обувь', slug: 'obuv', slot: 'shoes' } });
    feed = xml([{ sku: 'G', model: 'G', size: '38' }, { sku: 'S', model: 'S', category: 3, name: 'Сабо', size: '38' }, { sku: 'W', model: 'W', category: 3, name: 'Сабо', size: 'M8/W10' }]).replace('Инструменты', 'Сабо медицинские');
    const job = await sync(Buffer.from(feed as string));
    expect(job.unknown.map((u: { kind: string; of?: string; label: string }) => [u.kind, u.of ?? null, u.label]).sort()).toEqual([['size', null, '38'], ['size', 'shoes', 'M8/W10']]);
    const save = (items: object[]) => sup.put('/api/supplier/import/mappings').set('Origin', ORIGIN).send({ items, jobId: job.id });
    expect((await save([{ kind: 'size', of: 'shoes', label: 'M8/W10', value: 'XS' }])).body.message).toMatch(/Для обуви/);
    const res = await save([{ kind: 'size', label: '38', value: 'XS' }, { kind: 'size', of: 'shoes', label: 'M8/W10', value: '42' }]);
    expect(res.body.job).toMatchObject({ status: 'applied', errorRows: 0 });
    expect(res.body.mappings.map((m: { of: string | null; label: string; target: string }) => [m.of, m.label, m.target]).sort()).toEqual([[null, '38', 'XS'], ['shoes', 'M8/W10', '42']]);
    const size = Object.fromEntries((await prisma.productVariant.findMany()).map((v) => [v.sku, v.size]));
    expect(size).toEqual({ G: 'XS', S: '38', W: '42' });
  });

  it('сменились артикулы моделей, SKU прежние — товары те же, копий нет', async () => {
    await sync([{ sku: 'A', model: 'OLD-1' }, { sku: 'B', model: 'OLD-1', size: 'L' }, { sku: 'C', model: 'OLD-2' }, { sku: 'D', model: 'OLD-2', size: 'L' }]);
    await prisma.product.updateMany({ data: { moderationStatus: 'published', publishedAt: new Date() } });
    const before = await prisma.product.findMany({ orderBy: { externalId: 'asc' } });
    const job = await sync([{ sku: 'A', model: 'NEW-1', count: 2 }, { sku: 'B', model: 'NEW-1', size: 'L', color: 'леопард', count: 3 }, { sku: 'C', model: 'NEW-2' }, { sku: 'D', model: 'NEW-2', size: 'L' }]);
    expect(job).toMatchObject({ status: 'applied', newProducts: 0, holdReason: null });
    expect(await prisma.product.findMany({ orderBy: { externalId: 'asc' } })).toMatchObject([{ id: before[0].id, externalId: 'NEW-1', moderationStatus: 'published' }, { id: before[1].id, externalId: 'NEW-2' }]);
    const stock = async () => (await prisma.productVariant.findMany({ include: { product: true }, orderBy: { sku: 'asc' } })).map((v) => `${v.product.externalId} ${v.sku} ${v.stock}`).sort();
    expect(await stock()).toEqual(['NEW-1 A 2', 'NEW-1 B 3', 'NEW-2 C 5', 'NEW-2 D 5']);
    // Вещь перенесли в другую модель на витрине: переезжает она сама, с резервом и отказом, а не её копия
    const b = await prisma.productVariant.findFirstOrThrow({ where: { sku: 'B' } });
    await prisma.productVariant.update({ where: { id: b.id }, data: { reserved: 2, refusedStock: 1 } });
    await sync([{ sku: 'A', model: 'NEW-1' }, { sku: 'B', model: 'NEW-2', size: 'XL' }, { sku: 'C', model: 'NEW-2' }, { sku: 'D', model: 'NEW-2', size: 'L' }]);
    expect(await stock()).toEqual(['NEW-1 A 5', 'NEW-2 B 5', 'NEW-2 C 5', 'NEW-2 D 5']);
    expect(await prisma.productVariant.findUnique({ where: { id: b.id } })).toMatchObject({ productId: before[1].id, size: 'XL', reserved: 2, available: 3, refusedStock: null });
    // Из первой модели уехало всё — пустой карточки на витрине нет
    await sync([{ sku: 'A', model: 'NEW-2', size: 'S' }, { sku: 'B', model: 'NEW-2', size: 'XL' }, { sku: 'C', model: 'NEW-2' }, { sku: 'D', model: 'NEW-2', size: 'L' }]);
    expect(await prisma.product.findUnique({ where: { id: before[0].id }, include: { variants: true } })).toMatchObject({ moderationStatus: 'hidden', variants: [] });
    // Поставщик вернул разбивку — вещь приехала обратно, и карточка снова на витрине
    await sync([{ sku: 'A', model: 'NEW-1' }, { sku: 'B', model: 'NEW-2', size: 'XL' }, { sku: 'C', model: 'NEW-2' }, { sku: 'D', model: 'NEW-2', size: 'L' }]);
    expect(await prisma.product.findUnique({ where: { id: before[0].id }, include: { variants: true } })).toMatchObject({ moderationStatus: 'published', variants: [{ sku: 'A' }] });
  });

  it('пустую карточку, снятую с витрины, возвращает и новая вещь; снятую поставщиком не трогаем и предупреждаем', async () => {
    const publish = () => prisma.product.updateMany({ data: { moderationStatus: 'published', publishedAt: new Date() } });
    const state = async () => Object.fromEntries((await prisma.product.findMany({ include: { variants: { orderBy: { sku: 'asc' } } } })).map((p) => [p.externalId, `${p.moderationStatus} ${p.variants.map((v) => v.sku).join()}`]));
    await sync([{ sku: 'A', model: 'M1' }, { sku: 'B', model: 'M2', size: 'L' }]);
    await publish();
    // Прошлая запись оборвалась на полпути: карточка осталась на витрине пустой
    const m1 = await prisma.product.findFirstOrThrow({ where: { externalId: 'M1' } });
    const m2 = await prisma.product.findFirstOrThrow({ where: { externalId: 'M2' } });
    await prisma.productVariant.updateMany({ where: { sku: 'A' }, data: { productId: m2.id } });
    await sync([{ sku: 'A', model: 'M2' }, { sku: 'B', model: 'M2', size: 'L' }]);
    expect(await state()).toEqual({ M1: 'hidden ', M2: 'published A,B' });
    await sync([{ sku: 'N', model: 'M1' }, { sku: 'A', model: 'M2' }, { sku: 'B', model: 'M2', size: 'L' }]);
    expect(await state()).toEqual({ M1: 'published N', M2: 'published A,B' });

    await prisma.product.update({ where: { id: m1.id }, data: { moderationStatus: 'hidden' } });
    const job = await sync([{ sku: 'N', model: 'M1' }, { sku: 'A', model: 'M1', size: 'S' }, { sku: 'B', model: 'M2', size: 'L' }]);
    expect(await state()).toEqual({ M1: 'hidden A,N', M2: 'published B' });
    expect(job.summary.map((x: { message: string }) => x.message).join()).toMatch(/Карточка «Халат «Доктор»» снята с витрины, поэтому вещь больше не продаётся/);

    // Снял поставщик, а вещи уехали и вернулись: карточка всё равно снята
    await prisma.product.update({ where: { id: m1.id }, data: { moderationStatus: 'published' } });
    await sup.post(`/api/supplier/products/${m1.id}/hide`).set('Origin', ORIGIN).expect(200);
    await sync([{ sku: 'N', model: 'M2', size: 'XL' }, { sku: 'A', model: 'M2', size: 'S' }, { sku: 'B', model: 'M2', size: 'L' }]);
    expect(await state()).toEqual({ M1: 'hidden ', M2: 'published A,B,N' });
    await sync([{ sku: 'N', model: 'M1' }, { sku: 'A', model: 'M1', size: 'S' }, { sku: 'B', model: 'M2', size: 'L' }]);
    expect(await state()).toEqual({ M1: 'hidden A,N', M2: 'published B' });
  });

  it('карточка опустела, пока ждала модерации, а вещи вернулись — она снова в очереди', async () => {
    const photos = ['/1.jpg', '/2.jpg', '/3.jpg'];
    const pending = async () => (await prisma.product.findMany({ where: { moderationStatus: 'pending' }, orderBy: { externalId: 'asc' } })).map((p) => p.externalId);
    await sync([{ sku: 'A', model: 'G1', photos }, { sku: 'B', model: 'G2', size: 'L', photos }]);
    expect(await pending()).toEqual(['G1', 'G2']);
    await sync([{ sku: 'A', model: 'G1', photos }, { sku: 'B', model: 'G1', size: 'L', photos }]);
    expect(await pending()).toEqual(['G1']);
    await sync([{ sku: 'A', model: 'G1', photos }, { sku: 'B', model: 'G2', size: 'L', photos }]);
    expect(await pending()).toEqual(['G1', 'G2']);
  });

  it('две строки одной вещи сливаются: остаток — у той, что продавалась, а не у черновика', async () => {
    const night = `<?xml version="1.0"?>\n<!-- -->`;
    const at = new Date(Date.now() - 5 * 3600_000).toISOString();
    const nightly = (offers: Offer[]) => sync(Buffer.from(xml(offers, night).replace('<yml_catalog>', `<yml_catalog date="${at}">`)));
    await nightly([{ sku: 'DOC-48' }, { sku: 'DOC-50', size: 'L', model: 'DOC-48' }]);
    await prisma.product.updateMany({ data: { moderationStatus: 'published', publishedAt: new Date() } });
    const live = await prisma.product.findFirstOrThrow();
    // Поставщик начал черновик с тем же SKU и бросил: остаток 0 — просто значение формы
    const { colorId } = await prisma.productVariant.findFirstOrThrow();
    await prisma.product.create({ data: { supplierId, title: 'Черновик', slug: 'chernovik', brandId: live.brandId, categoryId: live.categoryId, gender: 'unisex', source: 'manual', variants: { create: { sku: 'DOC-48', size: 'M', colorId, price: 1, stock: 0, saidStock: 0, stockAt: new Date() } } } });
    await nightly([{ sku: 'DOC-48' }, { sku: 'DOC-50', size: 'L', model: 'DOC-48' }]);
    expect(await prisma.productVariant.findMany({ where: { sku: 'DOC-48' } })).toMatchObject([{ productId: live.id, stock: 5, saidStock: 5 }]);

    // Со снятой карточкой — так же: ни её ноль, ни давний отказ по ней не относятся к вещи, которая продаётся
    for (const o of [{ stock: 0 }, { stock: 0, refusedStock: 3 }]) {
      const day = new Date(Date.now() - 86400_000);
      await prisma.product.create({ data: { supplierId, title: 'Старый', slug: `old-${o.refusedStock}`, brandId: live.brandId, categoryId: live.categoryId, gender: 'unisex', source: 'manual', moderationStatus: 'hidden', publishedAt: day, variants: { create: { sku: 'DOC-48', size: 'M', colorId, price: 300000, saidStock: 0, stockAt: day, ...o } } } });
      await prisma.productVariant.updateMany({ where: { sku: 'DOC-48', productId: live.id }, data: { stock: 3, saidStock: 3, stockAt: new Date() } });
      await nightly([{ sku: 'DOC-48' }, { sku: 'DOC-50', size: 'L', model: 'DOC-48' }]);
      expect(await prisma.productVariant.findMany({ where: { sku: 'DOC-48' } })).toMatchObject([{ productId: live.id, stock: 3, refusedStock: null }]);
    }

    // Ночной фид делит модель, а днём поставщик вписал остаток сам: после публикации он и остаётся
    await prisma.productVariant.updateMany({ where: { sku: 'DOC-50' }, data: { stock: 10, saidStock: 10, stockAt: new Date() } });
    await nightly([{ sku: 'DOC-48' }, { sku: 'DOC-50', size: 'L', model: 'NEW', count: 0 }]);
    const fresh = await prisma.product.findFirstOrThrow({ where: { externalId: 'NEW' } });
    await prisma.product.update({ where: { id: fresh.id }, data: { moderationStatus: 'pending' } });
    await admin.post(`/api/admin/moderation/products/${fresh.id}/approve`).set('Origin', ORIGIN).expect(204);
    expect(await prisma.productVariant.findMany({ where: { sku: 'DOC-50' } })).toMatchObject([{ productId: fresh.id, stock: 10 }]);
  });

  it('под прежними SKU другие товары — пауза: на витрине всё прежнее, поставщик решает сам', async () => {
    await sync([{ sku: '1', model: 'OLD', name: 'Халат «Анна»' }, { sku: '2', model: 'OLD', name: 'Халат «Анна»', size: 'L' }]);
    await prisma.product.updateMany({ data: { moderationStatus: 'published', publishedAt: new Date() } });
    const swapped: Offer[] = [{ sku: '1', model: 'NEW', name: 'Костюм «Борис»', category: 2, price: 9000, count: 1 }, { sku: '2', model: 'NEW', name: 'Костюм «Борис»', category: 2, size: 'L', price: 9000, count: 1 }];
    const job = await sync(swapped);
    expect(job).toMatchObject({ status: 'checked', holdKind: 'replaced', holdReason: 'Под прежними SKU в фиде теперь другие товары: «Халат «Анна»» → «Костюм «Борис»».' });
    await sync(swapped);
    expect(await notes(/под прежними SKU другие товары/)).toBe(1);
    expect(await prisma.product.findMany({ include: { variants: true } })).toMatchObject([{ externalId: 'OLD', variants: [{ price: 300000, stock: 5 }, { price: 300000, stock: 5 }] }]);
    // Это те же товары — поставщик подтвердил, и дальше фид идёт сам
    const last = (await sup.get('/api/supplier/import')).body[0];
    await sup.post(`/api/supplier/import/${last.id}/apply`).set('Origin', ORIGIN).expect(200);
    expect(await prisma.product.findMany({ include: { variants: true } })).toMatchObject([{ externalId: 'NEW', variants: [{ price: 900000, stock: 1 }, { price: 900000, stock: 1 }] }]);
    expect(await sync(swapped)).toMatchObject({ status: 'applied', holdKind: null });
  });

  it('в фиде нет артикулов моделей, и номера раздали заново — тоже пауза; подтвердили — больше не спрашиваем', async () => {
    const plain = (offers: Offer[]) => sync(Buffer.from(xml(offers).replace(/ group_id="[^"]*"/g, '')));
    await plain([{ sku: '1', name: 'Халат «Анна»' }, { sku: '2', name: 'Халат «Вера»' }]);
    await prisma.product.updateMany({ data: { moderationStatus: 'published', publishedAt: new Date() } });
    const swapped: Offer[] = [{ sku: '1', name: 'Костюм «Борис»', category: 2, price: 9000 }, { sku: '2', name: 'Халат «Вера»' }];
    const job = await plain(swapped);
    expect(job).toMatchObject({ status: 'checked', holdKind: 'replaced', holdReason: expect.stringContaining('«Халат «Анна»» → «Костюм «Борис»»') });
    expect(await prisma.productVariant.count({ where: { price: 300000 } })).toBe(2);
    await sup.post(`/api/supplier/import/${job.id}/apply`).set('Origin', ORIGIN).expect(200);
    // Название ждёт модератора: до его решения фид на паузу каждый час не встаёт
    expect(await plain(swapped)).toMatchObject({ status: 'applied', holdKind: null });
    await prisma.productRevision.updateMany({ data: { status: 'rejected' } });
    expect(await plain(swapped)).toMatchObject({ status: 'applied', holdKind: null });
  });

  it('модель разделили, новая карточка ждёт модерации: вещь продаётся в прежней, после публикации переходит с заказами, корзиной и подпиской', async () => {
    const all = (o: Partial<Offer> = {}): Offer[] => [{ sku: 'A', model: 'OLD' }, { sku: 'B', model: 'OLD', size: 'L' }, { sku: 'C', model: 'OLD', size: 'XL', ...o }];
    await sync(all());
    await prisma.product.updateMany({ data: { moderationStatus: 'published', publishedAt: new Date() } });
    const c = await prisma.productVariant.findFirstOrThrow({ where: { sku: 'C' } });
    const user = await prisma.user.findFirstOrThrow({ where: { email: 'owner@sup.ru' } });
    await prisma.productVariant.update({ where: { id: c.id }, data: { reserved: 1 } });
    await prisma.cartItem.create({ data: { userId: user.id, variantId: c.id, qty: 1 } });
    await prisma.restockSubscription.create({ data: { variantId: c.id, email: 'wait@example.ru' } });
    await prisma.capsule.create({ data: { userId: user.id, variantNo: 1, total: 0, items: { create: { slot: 'coat', productId: c.productId, variantId: c.id } } } });

    const job = await sync(all({ model: 'NEW', name: 'Халат «Доктор» бирюзовый', color: 'Бирюзовый', count: 4, price: 3500 }));
    expect(job, JSON.stringify(job)).toMatchObject({ status: 'applied', newProducts: 0, updates: 3 });
    expect(job.summary.map((x: { message: string }) => x.message).join()).toMatch(/пока новая карточка не опубликована, продаётся там/);
    const fresh = await prisma.product.findFirstOrThrow({ where: { externalId: 'NEW' }, include: { variants: true } });
    // Прежняя вещь продаётся по новой цене и с новым остатком, цвет у неё прежний
    expect(await prisma.productVariant.findUnique({ where: { id: c.id } })).toMatchObject({ productId: c.productId, colorId: c.colorId, price: 350000, stock: 4, available: 3, movedToId: fresh.id });
    // Следующий синк ничего не портит и копий не добавляет
    await sync(all({ model: 'NEW', name: 'Халат «Доктор» бирюзовый', color: 'Бирюзовый', count: 6, price: 3500 }));
    expect((await prisma.productVariant.findMany({ where: { sku: 'C' } })).map((v) => v.stock)).toEqual([6, 6]);

    await prisma.product.update({ where: { id: fresh.id }, data: { moderationStatus: 'pending' } });
    await admin.post(`/api/admin/moderation/products/${fresh.id}/approve`).set('Origin', ORIGIN).expect(204);
    expect(await prisma.productVariant.findMany({ where: { sku: 'C' } })).toMatchObject([{ id: c.id, productId: fresh.id, colorId: fresh.variants[0].colorId, stock: 6, reserved: 1, available: 5, movedToId: null }]);
    expect([await prisma.cartItem.count({ where: { variantId: c.id } }), await prisma.restockSubscription.count({ where: { variantId: c.id } }), await prisma.capsuleItem.count({ where: { variantId: c.id, productId: fresh.id } })]).toEqual([1, 1, 1]);
    expect(await prisma.product.findUnique({ where: { id: c.productId }, include: { variants: { orderBy: { sku: 'asc' } } } })).toMatchObject({ moderationStatus: 'published', variants: [{ sku: 'A' }, { sku: 'B' }] });
  });

  it('у чужого товара такой же SKU: не трогаем его и предупреждаем', async () => {
    await sync([{ sku: 'A' }]);
    await prisma.product.updateMany({ data: { externalId: null, source: 'manual', title: 'Сабо', moderationStatus: 'published' } });
    await prisma.productVariant.updateMany({ data: { sku: 'M', fromFeed: false } });
    const job = await sync([{ sku: 'M', count: 9, price: 3500 }]);
    expect(job).toMatchObject({ status: 'applied', newProducts: 1, warningRows: 1 });
    expect(job.summary[0].message).toMatch(/такой же SKU у вашего товара «Сабо»/);
    expect(await prisma.product.findMany({ include: { variants: true }, orderBy: { createdAt: 'asc' } })).toMatchObject([{ title: 'Сабо', externalId: null, variants: [{ stock: 5, price: 300000 }] }, { title: 'Халат «Доктор»', variants: [{ stock: 9 }] }]);
  });

  it('карточка заведена вручную, потом подключили фид: это один товар, и текст карточки остаётся', async () => {
    await sync([{ sku: 'DOC-48' }]);
    await prisma.product.updateMany({ data: { externalId: null, source: 'manual', title: 'Мой халат', moderationStatus: 'published' } });
    await prisma.productVariant.updateMany({ data: { fromFeed: false } });
    const job = await sync([{ sku: 'DOC-48', count: 3, price: 3500 }, { sku: 'X' }]);
    expect(job.summary[0].message).toBe('это ваша карточка «Мой халат»: обновляем в ней цены и остатки');
    const mine = () => prisma.product.findFirstOrThrow({ where: { title: 'Мой халат' }, include: { variants: true, revisions: true } });
    expect(await mine()).toMatchObject({ manualOverride: true, revisions: [], variants: [{ sku: 'DOC-48', stock: 3, price: 350000, fromFeed: true }] });
    expect(await prisma.product.count()).toBe(2);
    // Дальше её ведёт фид: пропала из него — нет в наличии
    await sync([{ sku: 'X' }]);
    expect((await mine()).variants).toMatchObject([{ stock: 0 }]);
  });

  it('опечатка в цене не проходит и у карточки, заведённой вручную', async () => {
    await sync([{ sku: 'DOC-48' }]);
    await prisma.product.updateMany({ data: { externalId: null, source: 'manual', moderationStatus: 'published' } });
    await prisma.productVariant.updateMany({ data: { fromFeed: false } });
    expect(await sync([{ sku: 'DOC-48', price: 3, model: 'G' }, { sku: 'X' }])).toMatchObject({ errorRows: 1 });
    expect(await prisma.productVariant.findFirstOrThrow({ where: { sku: 'DOC-48' } })).toMatchObject({ price: 300000 });
  });

  it('брошенный черновик заполняет фид и отправляет на модерацию; черновик с описанием остаётся за поставщиком', async () => {
    await sync([{ sku: 'DOC-48' }, { sku: 'DOC-50', model: 'K' }]);
    await prisma.product.updateMany({ data: { externalId: null, source: 'manual', title: 'Черновик', moderationStatus: 'draft' } });
    const second = await prisma.product.findFirstOrThrow({ where: { variants: { some: { sku: 'DOC-50' } } } });
    await prisma.product.update({ where: { id: second.id }, data: { description: 'Мой текст' } });
    await prisma.productVariant.updateMany({ data: { fromFeed: false } });
    const photos = ['/1.jpg', '/2.jpg', '/3.jpg'];
    await sync([{ sku: 'DOC-48', photos }, { sku: 'DOC-50', model: 'K', photos }]);
    const all = await prisma.product.findMany({ include: { variants: true, media: true } });
    expect(all).toHaveLength(2);
    expect(all.find((p) => p.id !== second.id)).toMatchObject({ title: 'Халат «Доктор»', source: 'yml', manualOverride: false, moderationStatus: 'pending', submittedAt: expect.any(Date), media: { length: 3 } });
    expect(all.find((p) => p.id === second.id)).toMatchObject({ title: 'Черновик', manualOverride: true, moderationStatus: 'draft', externalId: 'K', media: [] });
  });

  it('вещь заведена вручную и ждёт карточку из фида: дальше её остаток ведёт фид', async () => {
    await sync([{ sku: 'DOC-48' }, { sku: 'DOC-50', size: 'L', model: 'DOC-48' }]);
    await prisma.product.updateMany({ data: { externalId: null, source: 'manual', title: 'Мой халат', moderationStatus: 'published', publishedAt: new Date() } });
    await prisma.productVariant.updateMany({ data: { fromFeed: false } });
    // Поставщик разделил модель: одна вещь осталась в его карточке, вторая уходит в новую
    await sync([{ sku: 'DOC-48', model: 'G1' }, { sku: 'DOC-50', size: 'L', model: 'G2' }]);
    const waiting = () => prisma.productVariant.findFirstOrThrow({ where: { product: { title: 'Мой халат' }, movedToId: { not: null } } });
    expect(await waiting()).toMatchObject({ fromFeed: true, stock: 5 });
    const { sku } = await waiting();
    await sync([sku === 'DOC-50' ? { sku: 'DOC-48', model: 'G1' } : { sku: 'DOC-50', size: 'L', model: 'G2' }]);
    expect((await prisma.productVariant.findMany({ where: { sku } })).map((v) => v.stock)).toEqual([0, 0]);
  });

  it('оборванный фид ничего не меняет', async () => {
    const offers: Offer[] = Array.from({ length: 10 }, (_, i) => ({ sku: `S-${i}`, model: `M-${i}` }));
    await sync(offers);
    const cut = xml(offers);
    const job = await sync(Buffer.from(cut.slice(0, cut.indexOf('<offer id="S-8"'))));
    expect(job).toMatchObject({ status: 'failed', failReason: expect.stringMatching(/Фид оборван/) });
    expect(await inStock()).toBe(10);
  });

  it('цена, упавшая в тысячу раз, в продажу не идёт, а остаток из строки берётся', async () => {
    await sync([{ sku: 'A', price: 4.59 }, { sku: 'B', model: 'B', price: 4590 }]);
    // Ошибку в черновике исправляет следующая выгрузка: покупатели его цену ещё не видели
    expect(await sync([{ sku: 'A', price: 4590 }, { sku: 'B', model: 'B', price: 4590 }])).toMatchObject({ errorRows: 0 });
    await prisma.product.updateMany({ data: { moderationStatus: 'published' } });
    const job = await sync([{ sku: 'A', price: 4.59, count: 1 }, { sku: 'B', model: 'B', price: 2990 }]);
    expect(job).toMatchObject({ status: 'applied', errorRows: 1 });
    expect(job.summary[0].message).toMatch(/отличается от нынешней \(4\s590 ₽\) больше чем в 10 раз/);
    expect((await prisma.productVariant.findMany({ orderBy: { sku: 'asc' } })).map((v) => [v.price, v.stock])).toEqual([[459000, 1], [299000, 5]]);
  });

  it('два синка подряд не удваивают фото', async () => {
    const photos = ['/1.jpg', '/2.jpg', '/3.jpg'];
    slow.set('/1.jpg', 100);
    await sync([{ sku: 'A' }]);
    const { id } = await prisma.product.findFirstOrThrow();
    const media = app.get(MediaService);
    const both = await Promise.all([1, 2].flatMap(() => photos.map((x, i) => media.addPhotoFromUrl(id, `${server.base}${x}`, i))));
    expect(new Set(both.map((m) => m.id)).size).toBe(3);
    expect(await prisma.productMedia.count()).toBe(3);
  });

  it('главное фото выбирают несколько синков сразу — не блокируют друг друга и не ошибаются', async () => {
    await sync([{ sku: 'A' }]);
    const { id } = await prisma.product.findFirstOrThrow();
    const rows = await Promise.all([3, 1, 2, 0, 5, 4].map((position) => prisma.productMedia.create({ data: { productId: id, type: 'photo', storageKey: `k${position}`, sourceUrl: `http://x/${position}`, position, isMain: position === 3 } })));
    const media = app.get(MediaService);
    // Повтор задачи находит готовое фото; правки соседа всё время меняют порядок строк в таблице
    const all = await Promise.allSettled(Array.from({ length: 60 }, (_, n) => (n % 4 ? media.addPhotoFromUrl(id, `http://x/${n % 6}`, n % 6) : prisma.productMedia.update({ where: { id: rows[n % 6].id }, data: { sizeBytes: n } }))));
    expect(all.filter((r) => r.status === 'rejected')).toEqual([]);
    expect((await prisma.productMedia.findMany({ where: { isMain: true } })).map((m) => m.position)).toEqual([0]);
  });

  it('CSV из русского Excel читается без искажений, файл проверяется заново после сопоставления', async () => {
    const head = 'Артикул модели;Название;Бренд;Категория;SKU;Размер;Рост;Цвет;Цена;Остаток';
    const file = win1251([head, 'Х-1;Халат «Ёлочка» № 5;Форма;Халаты;Х-1-48;48;170-176;Белый;4 590,00;12', 'Х-1;Халат «Ёлочка» № 5;Форма;Халаты;Х-1-50;50;170-176;Снег;4 590,00;есть'].join('\r\n'));
    const res = await sup.post('/api/supplier/import/file').set('Origin', ORIGIN).attach('file', file, 'price.csv');
    let job = (await sup.get(`/api/supplier/import/${res.body.id}`)).body;
    expect(job, JSON.stringify(job.errors)).toMatchObject({ status: 'checked', totalRows: 2, errorRows: 1, warningRows: 1 });
    const { colors } = await dictionaries(sup);
    job = (await sup.put('/api/supplier/import/mappings').set('Origin', ORIGIN).send({ jobId: job.id, items: [{ kind: 'color', label: 'Снег', colorId: colors[0].id }] })).body.job;
    expect(job).toMatchObject({ id: res.body.id, status: 'checked', errorRows: 0 });
    await sup.post(`/api/supplier/import/${job.id}/apply`).set('Origin', ORIGIN).expect(200);
    const p = await prisma.product.findFirstOrThrow({ include: { variants: { orderBy: { sku: 'asc' } } } });
    expect(p.title).toBe('Халат «Ёлочка» № 5');
    // Веса в файле нет — обычный для категории
    expect(p.variants[0]).toMatchObject({ sku: 'Х-1-48', size: 'L', heightRange: '170–176', supplierSize: '48 / 170-176', price: 459000, stock: 12, weightG: 500, lengthMm: 300 });
    expect(p.variants[1]).toMatchObject({ size: 'XL', stock: 1 });
    // Вписали настоящий вес — повторный импорт его не стирает
    await prisma.productVariant.update({ where: { id: p.variants[0].id }, data: { weightG: 777 } });
    const again = await sup.post('/api/supplier/import/file').set('Origin', ORIGIN).attach('file', file, 'price.csv');
    await sup.post(`/api/supplier/import/${again.body.id}/apply`).set('Origin', ORIGIN).expect(200);
    expect((await prisma.productVariant.findUniqueOrThrow({ where: { id: p.variants[0].id } })).weightG).toBe(777);
  });

  it('фид 1С в windows-1251 читается без искажений', async () => {
    const job = await sync(win1251(xml([{ sku: 'УТ-1', name: 'Халат «Ёлочка» № 5', size: '48' }], '<?xml version="1.0" encoding="windows-1251"?>')));
    expect(job).toMatchObject({ status: 'applied', errorRows: 0 });
    expect(await prisma.product.findFirstOrThrow({ include: { variants: true } })).toMatchObject({ title: 'Халат «Ёлочка» № 5', variants: [{ sku: 'УТ-1', size: 'L' }] });
  });

  it('вещь «48 / 170-176» попадает в капсулу покупателя L ростом 172 см', async () => {
    await sync([{ sku: 'A', size: '48', height: '170-176' }, { sku: 'B', model: 'B', size: '52', height: '170-176' }, { sku: 'C', model: 'C', size: '48', height: '182-188' }, { sku: 'D', model: 'D', size: '48-50', height: 'рост 170' }]);
    await prisma.supplier.update({ where: { id: supplierId }, data: { payoutStatus: 'active' } });
    await prisma.product.updateMany({ data: { moderationStatus: 'published', publishedAt: new Date() } });
    const buyer = await makeUser(app, 'buyer@example.ru');
    const { specialtyGroups } = await dictionaries(buyer);
    const saved = await buyer.put('/api/me/profile').set('Origin', ORIGIN).send({ gender: 'female', name: 'Анна', age: 30, heightCm: 172, sizeTop: 'L', specialtyIds: [specialtyGroups[0].specialties[0].id], budgetRange: 'gt25', complete: true });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const capsule = await prisma.capsuleItem.findMany({ where: { slot: 'gown' } });
    const alternatives = (await buyer.get('/api/me/capsule/1/gown/alternatives')).body as { variantId: string }[];
    const offered = new Set([...capsule.map((i) => i.variantId), ...alternatives.map((a) => a.variantId)]);
    const skus = (await prisma.productVariant.findMany({ where: { id: { in: [...offered].filter((x): x is string => !!x) } } })).map((v) => v.sku).sort();
    expect(skus).toEqual(['A', 'D']);

    // И в каталоге: фильтр по размеру и «Подходит вам»
    const titles = async (q: string) => (await buyer.get(`/api/catalog/products?${q}`)).body;
    expect((await titles('size=L')).total).toBe(3);
    expect((await titles('size=XL')).total).toBe(1);
    expect((await titles('fit=1')).total).toBe(2);
    expect((await titles('')).facets.sizes.map((s: { value: string; count: number }) => [s.value, s.count])).toEqual([['L', 3], ['XL', 1], ['XXL', 1]]);
  });

  it('главное фото — первое по списку, даже если скачалось последним', async () => {
    slow.set('/1.jpg', 150);
    // В тестах задачи идут по одной; здесь, как на сервере, фото качаются одновременно
    const jobs = app.get(JobsService);
    const real = jobs.enqueue.bind(jobs);
    const parallel: Promise<unknown>[] = [];
    const spy = vi.spyOn(jobs, 'enqueue').mockImplementation(async (name, data, opts) => {
      if (name !== 'import:photo') return real(name, data, opts);
      parallel.push(real(name, data, opts));
    });
    await sync([{ sku: 'A', photos: ['/1.jpg', '/2.jpg', '/3.jpg'] }]);
    await Promise.all(parallel);
    spy.mockRestore();
    const media = await prisma.productMedia.findMany({ orderBy: { position: 'asc' } });
    expect(media.map((m) => [m.sourceUrl!.slice(-6), m.position, m.isMain])).toEqual([['/1.jpg', 0, true], ['/2.jpg', 1, false], ['/3.jpg', 2, false]]);
  });

  it('прерванный импорт, которого нет в очереди, закрывается сразу и не мешает следующему', async () => {
    await sync([{ sku: 'A' }]);
    const lost = await prisma.importJob.create({ data: { supplierId, source: 'yml', status: 'applying', feedUrl: 'x', fileName: 'YML-фид', autoApply: true, stepAt: new Date(Date.now() - 5 * 60_000) } });
    const jobs = app.get(JobsService);
    const spy = vi.spyOn(jobs, 'unfinished').mockResolvedValue([{ jobId: lost.id }]);
    // Задача ещё в очереди: сервер перезапустился и продолжит её
    expect((await sync([{ sku: 'A' }])).id).toBe(lost.id);
    spy.mockResolvedValue(null);
    expect((await sync([{ sku: 'A' }])).id).toBe(lost.id);
    spy.mockResolvedValue([]);
    const next = await sync([{ sku: 'A', count: 8 }]);
    expect(next).toMatchObject({ status: 'applied' });
    expect(await prisma.importJob.findUniqueOrThrow({ where: { id: lost.id } })).toMatchObject({ status: 'failed', failReason: expect.stringMatching(/прерван/) });
    spy.mockRestore();
  });

  it('синк не снимает премиум-коллекцию и не ставит ту же правку на модерацию каждый час', async () => {
    await sync([{ sku: 'A' }]);
    await prisma.product.updateMany({ data: { moderationStatus: 'published', publishedAt: new Date(), premium: true } });
    await sync([{ sku: 'A' }]);
    expect(await prisma.productRevision.count()).toBe(0);
    await sync([{ sku: 'A', name: 'Халат «Новый»' }]);
    const rev = await prisma.productRevision.findFirstOrThrow();
    expect(rev.data).toMatchObject({ title: 'Халат «Новый»', premium: true });
    await prisma.productRevision.update({ where: { id: rev.id }, data: { status: 'rejected' } });
    await sync([{ sku: 'A', name: 'Халат «Новый»' }]);
    expect(await prisma.productRevision.findMany()).toEqual([expect.objectContaining({ id: rev.id, status: 'rejected' })]);
  });

  it('вес и габариты категории задаёт админ', async () => {
    const admin = await makeUser(app, 'admin2@example.ru', 'admin');
    const cat = await prisma.category.findFirstOrThrow({ where: { name: 'Халаты' } });
    const put = (body: object) => admin.put(`/api/admin/dictionaries/categories/${cat.id}`).set('Origin', ORIGIN).send({ name: cat.name, slug: cat.slug, slot: cat.slot, position: cat.position, parentId: cat.parentId, ...body });
    const saved = await put({ weightG: 640 });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    feed = xml([{ sku: 'A' }]).replace('<weight>0.5</weight><dimensions>30/25/5</dimensions>', '');
    await sup.put('/api/supplier/import/feed').set('Origin', ORIGIN).send({ url: `${server.base}/feed.xml` });
    expect(await prisma.productVariant.findFirstOrThrow()).toMatchObject({ weightG: 640, lengthMm: 300, widthMm: 250, heightMm: 50 });
    // Пустое поле — снова обычный вес для вида одежды
    expect((await put({ weightG: '' })).status).toBe(200);
    expect(await prisma.category.findUniqueOrThrow({ where: { id: cat.id } })).toMatchObject({ weightG: null });
  });
});
