import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/common/prisma.service';
import { StorageService } from '../src/common/storage.service';
import { backfillSizes } from '../src/products/sizes-backfill';
import { ORIGIN, bootApp, dictionaries, jpeg, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

/** Г8: «Отправить на модерацию» не создаёт копий, размеры в карточке — по справочнику */
describe('карточка товара в кабинете', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: Agent;
  let sup: Agent;
  let base: Record<string, unknown>;

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
  });
  afterAll(() => app.close());
  beforeEach(async () => {
    await resetDb(app);
    admin = await makeUser(app, 'admin@example.ru', 'admin');
    ({ agent: sup } = await makeSupplier(app, admin, 'a@sup.ru', '7707083893'));
    const { categories, colors } = await dictionaries(sup);
    const brand = (await sup.post('/api/supplier/brands').set('Origin', ORIGIN).send({ name: 'Форма' })).body;
    base = {
      title: 'Костюм «Лайт»', brandId: brand.id, categoryId: categories.find((c) => c.name === 'Костюмы')!.id, gender: 'female', description: 'Лёгкий костюм', specialtyIds: [],
      variants: [{ sku: 'L-1', size: '48', heightRange: 'рост 170', colorId: colors[0].id, price: 4590, stock: 3, weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 50 }],
      media: { order: [], mainId: null },
    };
  });
  const create = (body: object) => sup.post('/api/supplier/products').set('Origin', ORIGIN).send({ ...base, ...body });
  const submit = (id: string) => sup.post(`/api/supplier/products/${id}/submit`).set('Origin', ORIGIN);

  it('повтор создания и отправки — один товар в очереди', async () => {
    const requestId = randomUUID();
    const a = await create({ requestId });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    // Ответ потерялся, форма повторила запрос; одновременный повтор — тоже не копия
    const again = await Promise.all([create({ requestId, title: 'Костюм «Лайт» 2' }), create({ requestId, title: 'Костюм «Лайт» 2' })]);
    expect(again.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    expect(await prisma.product.findMany({ include: { variants: true } })).toMatchObject([{ id: a.body.id, title: 'Костюм «Лайт» 2', variants: [{ sku: 'L-1' }] }]);

    const early = await submit(a.body.id);
    expect([early.status, early.body.message]).toEqual([400, 'Нельзя отправить на модерацию: нужно минимум 3 фото (сейчас 0)']);
    for (let i = 0; i < 3; i++) await sup.post(`/api/supplier/products/${a.body.id}/media`).set('Origin', ORIGIN).attach('file', await jpeg(i), `${i}.jpg`).expect(201);
    expect((await submit(a.body.id)).body.moderationStatus).toBe('pending');
    expect((await submit(a.body.id)).status).toBe(200);
    expect(await prisma.product.count({ where: { moderationStatus: 'pending' } })).toBe(1);

    // Чужой номер карточки не открывает чужой товар
    const b = await makeSupplier(app, admin, 'b@sup.ru', '7736050003');
    const foreign = await b.agent.post('/api/supplier/products').set('Origin', ORIGIN).send({ ...base, requestId, title: 'Чужой' });
    expect(foreign.status).toBe(409);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: a.body.id } })).title).toBe('Костюм «Лайт» 2');
  });

  it('«L» и «48» одного цвета — одна вещь на сайте: сохранить как две нельзя', async () => {
    const v = (base.variants as object[])[0];
    const two = await create({ variants: [v, { ...v, sku: 'L-2', size: 'L', heightRange: '170–176' }] });
    expect([two.status, two.body.message]).toEqual([400, 'L-1 и L-2: одинаковые цвет, размер и рост — на сайте это L · 170–176']);
    expect((await create({ variants: [v, { ...v, sku: 'L-2', size: 'L', heightRange: '188–194' }] })).status).toBe(201);
  });

  it('вариант перекрасили в цвет соседнего — это та же вещь дважды', async () => {
    const { colors } = await dictionaries(sup);
    const v = (base.variants as object[])[0];
    const a = (await create({ variants: [v, { ...v, sku: 'L-2', colorId: colors[1].id }] })).body;
    const put = (variants: object[]) => sup.put(`/api/supplier/products/${a.id}`).set('Origin', ORIGIN).send({ ...base, variants });
    const same = await put(a.variants.map((x: object) => ({ ...x, colorId: colors[0].id })));
    expect([same.status, same.body.message]).toEqual([400, expect.stringMatching(/одинаковые цвет, размер и рост/)]);
    expect((await put(a.variants)).status).toBe(200);
  });

  it('детский размер карточки остаётся детским, даже если в названии этого нет', async () => {
    const v = (base.variants as object[])[0];
    const a = (await create({ title: 'Халат детский', variants: [{ ...v, size: '116', heightRange: '' }] })).body;
    expect(a.variants).toMatchObject([{ size: '116' }]);
    const renamed = await sup.put(`/api/supplier/products/${a.id}`).set('Origin', ORIGIN).send({ ...base, title: 'Халат «Айболит»', variants: [...a.variants, { ...v, sku: 'L-2', size: '122', heightRange: '' }] });
    expect(renamed.body.variants?.map((x: { size: string }) => x.size), JSON.stringify(renamed.body)).toEqual(['116', '122']);
  });

  it('карточка открыта, а вещь за это время уехала в другую: сохранить её второй копией нельзя', async () => {
    const [a, b] = [(await create({})).body, (await create({ title: 'Другой', variants: [{ ...(base.variants as object[])[0], sku: 'Z-1', size: 'S' }] })).body];
    await prisma.productVariant.update({ where: { id: a.variants[0].id }, data: { productId: b.id } });
    const saved = await sup.put(`/api/supplier/products/${a.id}`).set('Origin', ORIGIN).send({ ...base, variants: a.variants });
    expect([saved.status, saved.body.message]).toEqual([409, 'Варианта L-1 в этой карточке больше нет — обновите страницу']);
    expect(await prisma.productVariant.count({ where: { sku: 'L-1' } })).toBe(1);
  });

  it('вещь ждёт публикации новой карточки: остаток, вписанный в любой из двух, — общий', async () => {
    const [old, fresh] = [(await create({})).body, (await create({ title: 'Новая' })).body];
    await prisma.productVariant.update({ where: { id: old.variants[0].id }, data: { movedToId: fresh.id, stock: 0, refusedStock: 3, reserved: 0 } });
    const save = async (id: string, stock: number) => {
      const open = (await sup.get(`/api/supplier/products/${id}`)).body;
      const r = await sup.put(`/api/supplier/products/${id}`).set('Origin', ORIGIN).send({ ...base, title: open.title, variants: open.variants.map((v: { stock: number }) => ({ ...v, stock, stockWas: v.stock })) });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return (await prisma.productVariant.findMany({ where: { sku: 'L-1' } })).map((v) => [v.stock, v.refusedStock]);
    };
    expect(await save(fresh.id, 7)).toEqual([[7, null], [7, null]]);
    expect(await save(old.id, 2)).toEqual([[2, null], [2, null]]);
    // Цена — тоже: иначе после публикации вещь продавалась бы по старой
    const open = (await sup.get(`/api/supplier/products/${old.id}`)).body;
    await sup.put(`/api/supplier/products/${old.id}`).set('Origin', ORIGIN).send({ ...base, title: open.title, variants: open.variants.map((v: { stock: number }) => ({ ...v, price: 6000, oldPrice: 7000, stockWas: v.stock })) }).expect(200);
    expect((await prisma.productVariant.findMany()).map((v) => [v.price, v.oldPrice])).toEqual([[600000, 700000], [600000, 700000]]);
  });

  it('карточку с вещью из открытого заказа удалить нельзя, фото остаются', async () => {
    const p = (await create({})).body;
    await sup.post(`/api/supplier/products/${p.id}/media`).set('Origin', ORIGIN).attach('file', await jpeg(1), '1.jpg').expect(201);
    await prisma.productVariant.updateMany({ data: { reserved: 1 } });
    const remove = () => sup.delete(`/api/supplier/products/${p.id}`).set('Origin', ORIGIN);
    const busy = await remove();
    expect([busy.status, busy.body.message]).toEqual([409, 'В товаре есть вещи из открытых заказов — удалить его нельзя, пока они не отправлены']);
    expect(await prisma.productMedia.count()).toBe(1);
    await prisma.productVariant.updateMany({ data: { reserved: 0 } });
    expect((await remove()).status).toBeLessThan(300);
    expect([await prisma.product.count(), await prisma.productMedia.count()]).toEqual([0, 0]);
  });

  it('восемь фото и два видео сохраняются вместе', async () => {
    const a = (await create({})).body;
    const p = await prisma.product.findUniqueOrThrow({ where: { id: a.id } });
    await prisma.productMedia.createMany({ data: Array.from({ length: 10 }, (_, i) => ({ productId: p.id, type: i < 8 ? ('photo' as const) : ('video' as const), storageKey: `p/${i}.webp`, position: i })) });
    const order = (await prisma.productMedia.findMany({ orderBy: { position: 'desc' } })).map((m) => m.id);
    const saved = await sup.put(`/api/supplier/products/${a.id}`).set('Origin', ORIGIN).send({ ...base, variants: a.variants, media: { order, mainId: null } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.media.map((m: { id: string }) => m.id)).toEqual(order);
  });

  it('размеры, записанные до справочника, приводятся к нему один раз', async () => {
    const saved = await create({ title: 'Халат врача' });
    const shoes = await prisma.category.upsert({ where: { slug: 'obuv' }, update: { slot: 'shoes' }, create: { name: 'Обувь', slug: 'obuv', slot: 'shoes' } });
    const p = await prisma.product.findUniqueOrThrow({ where: { id: saved.body.id } });
    const own = await prisma.brand.create({ data: { name: 'Своя сетка', slug: 'own', sizeChart: { clothes: { columns: ['Российский', 'Международный'], rows: [['48', 'M']] } } } });
    const [special, sabo] = await Promise.all([
      prisma.product.create({ data: { supplierId: p.supplierId, brandId: own.id, categoryId: p.categoryId, title: 'Топ', slug: 'top', gender: 'female' } }),
      prisma.product.create({ data: { supplierId: p.supplierId, brandId: p.brandId, categoryId: shoes.id, title: 'Сабо', slug: 'sabo', gender: 'female' } }),
    ]);
    const { colorId } = await prisma.productVariant.findFirstOrThrow();
    const old = (productId: string, sku: string, size: string, heightRange: string | null = null, supplierSize: string | null = null) => ({ productId, sku, size, heightRange, supplierSize, colorId, price: 100, stock: 1 });
    await prisma.productVariant.createMany({ data: [old(p.id, '1', '48-50', 'рост 170'), old(p.id, '2', '2XL'), old(p.id, '3', 'особый'), old(special.id, '4', 'L', null, '48'), old(sabo.id, '5', '42'), old(p.id, '6', 'XS', null, '38')] });
    const run = await backfillSizes(prisma, true);
    expect([run.changed, await prisma.productVariant.count({ where: { size: '2XL' } })]).toEqual([3, 1]);
    expect(await backfillSizes(prisma)).toMatchObject({ changed: 3, unknown: [{ sku: '3', size: 'особый' }] });
    const got = Object.fromEntries((await prisma.productVariant.findMany()).map((v) => [v.sku, [v.size, v.heightRange, v.supplierSize]]));
    expect(got).toMatchObject({ 1: ['L–XL', '170–176', '48-50 / рост 170'], 2: ['XXL', null, '2XL'], 3: ['особый', null, null], 4: ['M', null, '48'], 5: ['42', null, null], 6: ['XS', null, '38'], 'L-1': ['L', '170–176', '48 / рост 170'] });
    expect((await backfillSizes(prisma)).changed).toBe(0);
  });

  it('варианты не прошли проверку — товара без них не остаётся', async () => {
    const v = (base.variants as object[])[0];
    const bad = await create({ variants: [{ ...v, size: 'пятый' }] });
    expect([bad.status, bad.body.message]).toEqual([400, 'L-1: размера «пятый» нет в справочнике. Подойдут L, 48, 48–50 или «без размера»']);
    expect((await create({ variants: [{ ...v, heightRange: 'высокий' }] })).body.message).toMatch(/рост «высокий» не понят/);
    expect((await create({ variants: [v, v] })).body.message).toMatch(/повторяется/);
    expect(await prisma.product.count()).toBe(0);
  });

  it('размер приводится к справочнику: «48 / рост 170» → L, 170–176; у бренда со своей таблицей — по ней', async () => {
    const a = (await create({})).body;
    expect(a.variants).toMatchObject([{ size: 'L', heightRange: '170–176', supplierSize: '48 / рост 170', stock: 3, reserved: 0, available: 3 }]);
    // Сохранение без правок размера не теряет написание поставщика
    const saved = await sup.put(`/api/supplier/products/${a.id}`).set('Origin', ORIGIN).send({ ...base, variants: a.variants });
    expect(saved.body.variants).toMatchObject([{ size: 'L', supplierSize: '48 / рост 170' }]);

    await prisma.brand.updateMany({ data: { sizeChart: { clothes: { columns: ['Размер', 'Российский', 'Международный'], rows: [['1', '48-50', 'M']] }, shoes: { columns: [], rows: [] } } } });
    expect((await create({})).body.variants).toMatchObject([{ size: 'M', supplierSize: '48 / рост 170' }]);
    expect((await sup.get('/api/dictionaries')).body.brands[0].clothes.rows).toEqual([['1', '48-50', 'M']]);
  });

  /** Форма помнит, что ей прислал сервер, и отправляет это вместе со своим списком — как ProductForm */
  describe('карточка открыта в двух вкладках', () => {
    type Card = { id: string; variants: { id: string; price: number }[]; media: { id: string; isMain: boolean }[]; revision: { id: string; status: string } | null };
    type Tab = { card: Card; was: { order: string[]; mainId: string | null; uploaded: string[] } };
    let id: string;
    const ids = (c: { media: { id: string }[] }) => c.media.map((m) => m.id);
    const main = (c: Card) => c.media.find((m) => m.isMain)?.id ?? null;
    const now = async (): Promise<Card> => (await sup.get(`/api/supplier/products/${id}`).expect(200)).body;
    const open = async (): Promise<Tab> => {
      const card = await now();
      return { card, was: { order: ids(card), mainId: main(card), uploaded: [] } };
    };
    const upload = async (tab: Tab, seed: number) => {
      const res = await sup.post(`/api/supplier/products/${id}/media`).set('Origin', ORIGIN).attach('file', await jpeg(seed), `${seed}.jpg`);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const added = ids(res.body).filter((m) => !tab.was.order.includes(m) && !tab.was.uploaded.includes(m));
      tab.was.uploaded.push(...added);
      return added.at(-1)!;
    };
    const save = async (tab: Tab, media: { order?: string[]; mainId?: string | null } = {}, over: object = {}): Promise<Card> => {
      const res = await sup.put(`/api/supplier/products/${id}`).set('Origin', ORIGIN).send({ ...base, variants: tab.card.variants, ...over, media: { order: tab.was.order, mainId: tab.was.mainId, ...media, was: tab.was } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body;
    };
    /** Поменяли только цену и остаток */
    const reprice = (tab: Tab) => save(tab, {}, { variants: tab.card.variants.map((v) => ({ ...v, price: 3990, stock: 7 })) });
    const repriced = { variants: [{ price: 3990, stock: 7 }] };
    const stored = async () => Promise.all((await prisma.productMedia.findMany({ where: { productId: id } })).map((m) => app.get(StorageService).exists(m.storageKey)));

    beforeEach(async () => {
      id = (await create({})).body.id;
      const tab = await open();
      for (const seed of [0, 1, 2]) await upload(tab, seed);
      await save(tab, { order: tab.was.uploaded, mainId: tab.was.uploaded[0] });
    });
    const publish = async () => {
      await submit(id).expect(200);
      await admin.post(`/api/admin/moderation/products/${id}/approve`).set('Origin', ORIGIN).send({}).expect(204);
    };

    it('черновик: цена и остаток из одной не трогают фото, порядок и главное из другой', async () => {
      const [a, b] = [await open(), await open()];
      const added = await upload(b, 3);
      const order = [added, ...b.was.order.slice(1)];
      // Во второй вкладке одно фото убрали, новое поставили первым и главным
      expect(ids(await save(b, { order, mainId: added }))).toEqual(order);
      const saved = await reprice(a);
      expect(saved).toMatchObject(repriced);
      expect([ids(saved), main(saved)]).toEqual([order, added]);
      expect(await stored()).toEqual([true, true, true]);
    });

    it('черновик: в обеих меняли фото — остаётся загруженное в обеих, убранное в любой не возвращается', async () => {
      const [a, b] = [await open(), await open()];
      const [first, second, third] = a.was.order;
      const theirs = await upload(b, 3);
      await save(b, { order: [first, third, theirs] });
      const mine = await upload(a, 4);
      // Ответ на загрузку показал первой вкладке и чужое фото: она его тоже видит
      expect(a.was.uploaded).toEqual([theirs, mine]);
      const late = await upload(b, 5);
      const saved = await save(a, { order: [third, second, mine, theirs], mainId: third });
      expect([ids(saved), main(saved)]).toEqual([[third, mine, theirs, late], third]);
      expect(await stored()).toEqual([true, true, true, true]);
    });

    it('на витрине: правка другой вкладки с новым фото доходит до модератора и покупателей', async () => {
      await publish();
      const [a, b] = [await open(), await open()];
      const [first, second, third] = a.was.order;
      const added = await upload(b, 3);
      await save(b, { order: [second, added, third], mainId: second });
      const saved = await reprice(a);
      expect(saved).toMatchObject({ ...repriced, revision: { status: 'pending' } });
      expect([ids(saved), main(saved)]).toEqual([[second, added, third], second]);

      // Теперь фото меняют и в первой: своё применяется, чужое остаётся
      const again = await save(a, { order: [third, second, first] });
      expect([ids(again), main(again)]).toEqual([[third, second, added], second]);
      await admin.post(`/api/admin/moderation/revisions/${again.revision!.id}/approve`).set('Origin', ORIGIN).send({}).expect(204);
      const live = await prisma.productMedia.findMany({ where: { productId: id }, orderBy: { position: 'asc' } });
      expect(live.map((m) => [m.id, m.approved, m.isMain])).toEqual([[third, true, false], [second, true, true], [added, true, false]]);
      expect(await stored()).toEqual([true, true, true]);
    });

    it('на витрине: загруженное, но ещё не сохранённое в другой вкладке не пропадает и само на модерацию не уходит', async () => {
      await publish();
      const [a, b] = [await open(), await open()];
      const added = await upload(b, 3);
      expect(await reprice(a)).toMatchObject({ ...repriced, revision: null });
      expect(ids(await save(b, { order: [...b.was.order, added] }))).toEqual([...b.was.order, added]);
      expect((await now()).revision).toMatchObject({ status: 'pending' });

      // Загрузили и тут же убрали в той же форме — это её файл, он удаляется
      const c = await open();
      const extra = await upload(c, 4);
      const saved = await save(c, { order: b.was.order });
      expect([ids(saved), saved.revision]).toEqual([b.was.order, null]);
      expect(await prisma.productMedia.count({ where: { id: { in: [added, extra] } } })).toBe(0);
    });

    it('фото, которое загрузили раньше и не сохранили, уходит на модерацию, когда форму с ним сохраняют', async () => {
      await publish();
      const added = await upload(await open(), 3);
      const tab = await open();
      expect(tab.was.order).toContain(added);
      const saved = await save(tab);
      expect(saved.revision).toMatchObject({ status: 'pending' });
      expect(ids(saved)).toEqual(tab.was.order);
    });
  });
});
