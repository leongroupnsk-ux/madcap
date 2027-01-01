import type { INestApplication } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../src/common/prisma.service';
import { ImportService } from '../src/import/import.service';
import { remoteFetchOptions } from '../src/products/remote-fetch';
import { ORIGIN, bootApp, fileServer, jpeg, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

const HEAD = ['Артикул модели', 'Название', 'Бренд', 'Категория', 'Пол', 'Описание', 'Специальности', 'SKU', 'Размер', 'Ростовка', 'Цвет', 'Цена, ₽', 'Старая цена, ₽', 'Остаток, шт', 'Вес, г', 'Длина, мм', 'Ширина, мм', 'Высота, мм', 'Фото (ссылки через |)'];

async function xlsx(rows: (string | number)[][]) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Товары');
  ws.addRow(HEAD);
  rows.forEach((r) => ws.addRow(r));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('импорт каталога', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let sup: Agent;
  let admin: Agent;
  let supplierId: string;
  let server: Awaited<ReturnType<typeof fileServer>>;
  let feed = '';

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
    server = await fileServer({
      '/1.jpg': async () => ({ type: 'image/jpeg', body: await jpeg(1) }),
      '/2.jpg': async () => ({ type: 'image/jpeg', body: await jpeg(2) }),
      '/3.jpg': async () => ({ type: 'image/jpeg', body: await jpeg(3) }),
      '/tiny.jpg': async () => ({ type: 'image/jpeg', body: await jpeg(4, 100) }),
      '/feed.xml': async () => ({ type: 'application/xml', body: feed }),
    });
  });
  beforeEach(async () => {
    await resetDb(app);
    admin = await makeUser(app, 'admin@example.ru', 'admin');
    ({ agent: sup, supplierId } = await makeSupplier(app, admin, 'owner@sup.ru', '7707083893'));
  });
  afterAll(async () => {
    await server.close();
    await app.close();
  });

  const photos = () => `${server.base}/1.jpg|${server.base}/2.jpg|${server.base}/3.jpg`;
  const row = (sku: string, size: string, stock: number, extra: Partial<Record<number, string | number>> = {}) => {
    const r: (string | number)[] = ['MT-1101', 'Костюм «Хирург»', 'МедТекс', 'Костюмы', 'Унисекс', 'Скраб-костюм', 'Хирург', sku, size, '170–176', 'Бирюзовый', 4590, 5290, stock, 600, 300, 250, 50, photos()];
    for (const [i, v] of Object.entries(extra)) r[Number(i)] = v;
    return r;
  };
  const upload = async (buf: Buffer, name = 'catalog.xlsx') => {
    const res = await sup.post('/api/supplier/import/file').set('Origin', ORIGIN).attach('file', buf, name);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return (await sup.get(`/api/supplier/import/${res.body.id}`)).body;
  };

  it('шаблон скачивается и содержит колонки', async () => {
    const res = await sup.get('/api/supplier/import/template.xlsx').buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    expect(wb.getWorksheet('Товары')!.getRow(1).getCell(1).value).toBe('Артикул модели');
  });

  it('проверка без записи: счётчики и ошибки по строкам; применение создаёт товар с фото', async () => {
    const job = await upload(
      await xlsx([
        row('MT-1101-M', 'M', 12),
        row('MT-1101-L', 'L', 7),
        row('MT-1101-XL', 'XL', 3, { 10: 'Фиолетовый' }),
        row('MT-1101-S', 'S', -1),
        row('MT-1101-M', 'M', 1),
      ]),
    );
    expect(job).toMatchObject({ status: 'checked', totalRows: 5, newProducts: 3, updates: 0, errorRows: 2, warningRows: 1 });
    expect(job.errors.map((e: { row: number; field: string }) => `${e.row}:${e.field}`)).toEqual(['4:color', '6:sku', '5:stock']);
    // Минус в учётной системе — вещи нет: это замечание, а не ошибка строки
    expect(job.summary).toContainEqual(expect.objectContaining({ level: 'warning', field: 'stock', message: 'остаток «-1» меньше нуля: считаем, что вещи нет', rows: [5] }));
    expect(await prisma.product.count()).toBe(0);

    const applied = await sup.post(`/api/supplier/import/${job.id}/apply`).set('Origin', ORIGIN);
    expect(applied.body.status).toBe('applied');
    const p = await prisma.product.findFirstOrThrow({ where: { supplierId }, include: { variants: true, media: true, specialties: true } });
    expect(p).toMatchObject({ externalId: 'MT-1101', source: 'file', moderationStatus: 'pending' });
    expect(p.variants.map((v) => `${v.sku} ${v.stock}`).sort()).toEqual(['MT-1101-L 7', 'MT-1101-M 12', 'MT-1101-S 0']);
    expect(p.media).toHaveLength(3);
    expect(p.specialties).toHaveLength(1);
  });

  it('повторный импорт: цены и остатки обновляются, ручные правки не перетираются', async () => {
    const first = await upload(await xlsx([row('MT-1101-M', 'M', 12)]));
    await sup.post(`/api/supplier/import/${first.id}/apply`).set('Origin', ORIGIN);
    await prisma.product.updateMany({ data: { manualOverride: true, title: 'Название от поставщика вручную' } });

    const second = await upload(await xlsx([row('MT-1101-M', 'M', 2, { 11: 3990 })]));
    expect(second).toMatchObject({ newProducts: 0, updates: 1 });
    await sup.post(`/api/supplier/import/${second.id}/apply`).set('Origin', ORIGIN);
    const p = await prisma.product.findFirstOrThrow({ include: { variants: true } });
    expect(p.variants[0]).toMatchObject({ stock: 2, price: 399000 });
    expect(p.title).toBe('Название от поставщика вручную');
  });

  describe('пока шла запись, карточку изменил человек', () => {
    const apply = async (id: string) => expect((await sup.post(`/api/supplier/import/${id}/apply`).set('Origin', ORIGIN).expect(200)).body).toMatchObject({ status: 'applied' });
    const approve = (id: string) => admin.post(`/api/admin/moderation/products/${id}/approve`).set('Origin', ORIGIN).expect((r) => expect(r.status, JSON.stringify(r.body)).toBeLessThan(300));
    const applied = async (rows: (string | number)[][]) => apply((await upload(await xlsx(rows))).id);
    /** Сделать это, когда карточки уже прочитаны, а запись ещё не началась */
    const midway = (act: () => Promise<unknown>) => {
      const service = app.get(ImportService) as unknown as { ensureBrand: (name: string) => Promise<string> };
      const ensureBrand = service.ensureBrand.bind(service);
      return vi.spyOn(service, 'ensureBrand').mockImplementationOnce(async (name) => {
        await act();
        return ensureBrand(name);
      });
    };
    const card = (id: string) => prisma.product.findUniqueOrThrow({ where: { id }, include: { specialties: true, revisions: true, media: true, variants: true } });
    const only = async () => (await prisma.product.findFirstOrThrow()).id;
    const changed = () => xlsx([row('MT-1101-M', 'M', 12, { 5: 'Из файла', 6: '' })]);

    it('модератор опубликовал: новое описание и специальности становятся правкой на модерации', async () => {
      await applied([row('MT-1101-M', 'M', 12)]);
      const id = await only();
      const job = await upload(await changed());
      const spy = midway(() => approve(id));
      await apply(job.id);
      expect(spy).toHaveBeenCalled();
      const p = await card(id);
      expect(p).toMatchObject({ moderationStatus: 'published', description: 'Скраб-костюм' });
      expect(p.specialties).toHaveLength(1);
      expect(p.revisions).toHaveLength(1);
      const data = p.revisions[0]!.data as { description: string; specialtyIds: string[]; media: { order: string[] } };
      expect(data).toMatchObject({ description: 'Из файла', specialtyIds: [] });
      expect([...data.media.order].sort()).toEqual(p.media.map((m) => m.id).sort());
    });

    it.each(['pending', 'published'])('поставщик сохранил свой текст (карточка %s): файл его не стирает', async (status) => {
      await applied([row('MT-1101-M', 'M', 12)]);
      const id = await only();
      if (status === 'published') await approve(id);
      const job = await upload(await changed());
      const was = (await sup.get(`/api/supplier/products/${id}`).expect(200)).body;
      const spy = midway(() => sup.put(`/api/supplier/products/${id}`).set('Origin', ORIGIN).send({ ...was, description: 'Написал поставщик', media: { order: was.media.map((m: { id: string }) => m.id), mainId: was.media[0].id } }).expect((r) => expect(r.status, JSON.stringify(r.body)).toBe(200)));
      await apply(job.id);
      expect(spy).toHaveBeenCalled();
      const p = await card(id);
      expect(p).toMatchObject({ moderationStatus: status, manualOverride: true, description: status === 'pending' ? 'Написал поставщик' : 'Скраб-костюм' });
      expect(p.revisions.map((r) => (r.data as { description: string }).description)).toEqual(status === 'pending' ? [] : ['Написал поставщик']);
      // Цены и остатки файл обновляет всегда
      expect(p.variants[0]!.stock).toBe(12);
    });

    it.each(['до записи вещей', 'между ценами и новыми вещами'])('вещь переезжает в карточку, которую опубликовали %s: она одна, в новой карточке, с прежним резервом', async (when) => {
      const second = (extra = {}) => row('MT-2202-S', 'S', 3, { 0: 'MT-2202', 1: 'Костюм «Терапевт»', ...extra });
      await applied([row('MT-1101-M', 'M', 12), row('MT-1101-L', 'L', 1)]);
      const from = await only();
      await approve(from);
      await applied([second()]);
      const to = (await prisma.product.findFirstOrThrow({ where: { externalId: 'MT-2202' } })).id;
      const thing = await prisma.productVariant.findFirstOrThrow({ where: { sku: 'MT-1101-L' } });
      await prisma.productVariant.update({ where: { id: thing.id }, data: { reserved: 1 } });
      const job = await upload(await xlsx([row('MT-1101-M', 'M', 12), second(), second({ 7: 'MT-1101-L', 8: 'L', 13: 1 })]));
      if (when === 'до записи вещей') midway(() => approve(to));
      else {
        // Последнее перед созданием копии — запись цен: публикуем сразу после неё
        const edits = prisma.$transaction.bind(prisma) as (x: unknown, o?: unknown) => Promise<unknown>;
        let done = false;
        vi.spyOn(prisma, '$transaction').mockImplementation((async (x: unknown, o?: unknown) => {
          const res = await edits(x, o);
          if (!done && Array.isArray(x) && (await prisma.productVariant.count({ where: { id: thing.id, movedToId: to } }))) {
            done = true;
            await approve(to);
          }
          return res;
        }) as never);
      }
      await apply(job.id);
      vi.restoreAllMocks();
      const rows = await prisma.productVariant.findMany({ where: { sku: 'MT-1101-L' } });
      expect(rows.map((v) => [v.id, v.productId, v.stock, v.reserved, v.movedToId])).toEqual([[thing.id, to, 1, 1, null]]);
      expect((await card(to)).moderationStatus).toBe('published');
      expect((await card(from)).variants.map((v) => v.sku)).toEqual(['MT-1101-M']);
    });

    /** L уже ждёт переезда из опубликованной MT-1101 в MT-2202; следующий файл пишется, и тут модератор публикует MT-2202 */
    it.each([
      ['перед записью новой цены', 'MT-2202'],
      ['а прежнюю карточку поставщик скрыл', 'MT-2202'],
      ['а файл вернул вещь обратно', 'MT-1101'],
    ])('публикация перенесла ждавшую вещь сама, %s: загрузка проходит, остатки записаны, вещь одна', async (when, home) => {
      const second = (extra = {}) => row('MT-2202-S', 'S', 3, { 0: 'MT-2202', 1: 'Костюм «Терапевт»', ...extra });
      const inSecond = (price = 4590) => second({ 7: 'MT-1101-L', 8: 'L', 11: price, 13: 1 });
      await applied([row('MT-1101-M', 'M', 12), row('MT-1101-L', 'L', 1)]);
      const from = await only();
      await approve(from);
      await applied([row('MT-1101-M', 'M', 12), second(), inSecond()]);
      const to = (await prisma.product.findFirstOrThrow({ where: { externalId: 'MT-2202' } })).id;
      const thing = await prisma.productVariant.findFirstOrThrow({ where: { sku: 'MT-1101-L', productId: from } });
      expect(thing.movedToId).toBe(to);
      await prisma.productVariant.update({ where: { id: thing.id }, data: { reserved: 1 } });
      if (when.includes('скрыл')) await sup.post(`/api/supplier/products/${from}/hide`).set('Origin', ORIGIN).expect((r) => expect(r.status, JSON.stringify(r.body)).toBeLessThan(300));

      const job = await upload(await xlsx(home === 'MT-1101' ? [row('MT-1101-M', 'M', 5), row('MT-1101-L', 'L', 1), second()] : [row('MT-1101-M', 'M', 5), second(), inSecond(4990)]));
      let done = 0;
      const publish = async () => {
        done++;
        await approve(to);
      };
      if (!when.startsWith('перед')) midway(publish);
      else {
        const real = prisma.$transaction.bind(prisma) as (x: unknown, o?: unknown) => Promise<unknown>;
        vi.spyOn(prisma, '$transaction').mockImplementation((async (x: unknown, o?: unknown) => {
          // Пачка записей, а не функция, — это цены. В MT-1101 они прежние, и пачка только у MT-2202
          if (Array.isArray(x) && !done) await publish();
          return real(x, o);
        }) as never);
      }
      await apply(job.id);
      vi.restoreAllMocks();
      expect(done).toBe(1);
      const rows = await prisma.productVariant.findMany({ where: { sku: 'MT-1101-L' } });
      expect(rows.map((v) => [v.id, v.productId, v.stock, v.reserved, v.movedToId, v.price])).toEqual([[thing.id, home === 'MT-1101' ? from : to, 1, 1, null, home === 'MT-1101' ? 459000 : 499000]]);
      expect((await prisma.productVariant.findFirstOrThrow({ where: { sku: 'MT-1101-M' } })).stock).toBe(5);
      expect((await card(to)).moderationStatus).toBe('published');
    });

    it('вещь ждала переезда, файл отправил её в третью карточку, а вторую тут же опубликовали: продаётся там, где была, и ждёт третью', async () => {
      const other = (model: string, sku: string, size: string) => row(sku, size, 3, { 0: model, 1: `Костюм ${model}` });
      const l = (model: string) => row('MT-1101-L', 'L', 1, { 0: model, 1: `Костюм ${model}` });
      await applied([row('MT-1101-M', 'M', 12), row('MT-1101-L', 'L', 1)]);
      await approve(await only());
      await applied([row('MT-1101-M', 'M', 12), other('MT-2202', 'MT-2202-S', 'S'), l('MT-2202')]);
      const id = async (externalId: string) => (await prisma.product.findFirstOrThrow({ where: { externalId } })).id;
      const second = await id('MT-2202');
      const job = await upload(await xlsx([row('MT-1101-M', 'M', 12), other('MT-2202', 'MT-2202-S', 'S'), other('MT-3303', 'MT-3303-S', 'S'), l('MT-3303')]));
      midway(() => approve(second));
      await apply(job.id);
      vi.restoreAllMocks();
      const third = await id('MT-3303');
      const where = async () => (await prisma.productVariant.findMany({ where: { sku: 'MT-1101-L' }, include: { product: true } })).map((v) => [v.product.externalId, v.product.moderationStatus, v.movedToId]).sort();
      expect(await where()).toEqual([['MT-2202', 'published', third], ['MT-3303', 'pending', null]]);
      await approve(third);
      expect(await where()).toEqual([['MT-3303', 'published', null]]);
    });

    it('поставщик переименовал или удалил вещь, которую переносит файл: загрузка проходит, в файле она — новая', async () => {
      const second = row('MT-2202-S', 'S', 3, { 0: 'MT-2202', 1: 'Костюм «Терапевт»' });
      const inSecond = row('MT-1101-L', 'L', 1, { 0: 'MT-2202', 1: 'Костюм «Терапевт»' });
      const skus = async () => (await prisma.productVariant.findMany({ include: { product: true } })).map((v) => `${v.product.externalId}: ${v.sku} ${v.stock}`).sort();
      await applied([row('MT-1101-M', 'M', 12), row('MT-1101-L', 'L', 1)]);
      await approve(await only());
      await applied([row('MT-1101-M', 'M', 12), second, inSecond]);
      // Файл возвращает вещь в прежнюю карточку, а в кабинете обе её строки назвали иначе
      let job = await upload(await xlsx([row('MT-1101-M', 'M', 5), row('MT-1101-L', 'L', 1), second]));
      midway(() => prisma.productVariant.updateMany({ where: { sku: 'MT-1101-L' }, data: { sku: 'MT-1101-LARGE' } }));
      await apply(job.id);
      vi.restoreAllMocks();
      expect(await skus()).toEqual(['MT-1101: MT-1101-L 1', 'MT-1101: MT-1101-LARGE 1', 'MT-1101: MT-1101-M 5', 'MT-2202: MT-1101-LARGE 1', 'MT-2202: MT-2202-S 3']);

      // Кабинет удаляет вещь прямо во время переноса: дожидаемся его и заводим её заново
      await approve((await prisma.product.findFirstOrThrow({ where: { externalId: 'MT-2202' } })).id);
      job = await upload(await xlsx([row('MT-1101-M', 'M', 7), second, inSecond]));
      let removed: Promise<unknown> = Promise.resolve();
      midway(async () => {
        await new Promise<void>((locked) => {
          removed = prisma.$transaction(async (tx) => {
            await tx.productVariant.deleteMany({ where: { sku: 'MT-1101-L' } });
            locked();
            await new Promise((r) => setTimeout(r, 700));
          });
        });
      });
      await apply(job.id);
      await removed;
      expect((await skus()).filter((x) => /-(L|M) /.test(x))).toEqual(['MT-1101: MT-1101-M 7', 'MT-2202: MT-1101-L 1']);
    });
  });

    it('CSV с разделителем «;» и битые фото попадают в отчёт', async () => {
    const csv = [HEAD.join(';'), row('MT-1101-M', 'M', 5, { 18: `${server.base}/1.jpg|${server.base}/tiny.jpg|${server.base}/missing.jpg` }).join(';')].join('\n');
    const job = await upload(Buffer.from(csv, 'utf8'), 'catalog.csv');
    expect(job.status).toBe('checked');
    await sup.post(`/api/supplier/import/${job.id}/apply`).set('Origin', ORIGIN);
    const after = (await sup.get(`/api/supplier/import/${job.id}`)).body;
    expect(after.errors.map((e: { message: string }) => e.message).join('\n')).toMatch(/400×400[\s\S]*404/);
    const p = await prisma.product.findFirstOrThrow({ include: { media: true } });
    expect(p.media).toHaveLength(1);
    expect(p.moderationStatus).toBe('pending');
  });

  it('файл без нужных колонок — понятная ошибка', async () => {
    const res = await sup.post('/api/supplier/import/file').set('Origin', ORIGIN).attach('file', Buffer.from('a;b\n1;2'), 'x.csv');
    const job = (await sup.get(`/api/supplier/import/${res.body.id}`)).body;
    expect(job.status).toBe('failed');
    expect(job.failReason).toMatch(/Не нашли строку заголовков/);
  });

  it('YML-фид: синк с автоприменением, пропавшие позиции обнуляются', async () => {
    const offer = (id: string, size: string, count: number) =>
      `<offer id="${id}" group_id="G1" available="true"><name>Халат «Доктор»</name><vendor>Форма+</vendor><price>6290</price><categoryId>2</categoryId>` +
      `<picture>${server.base}/1.jpg</picture><picture>${server.base}/2.jpg</picture><picture>${server.base}/3.jpg</picture>` +
      `<description>&lt;p&gt;Медицинский халат&lt;/p&gt;</description><param name="Размер">${size}</param><param name="Цвет">Белый</param>` +
      `<count>${count}</count><weight>0.7</weight><dimensions>30/25/5</dimensions></offer>`;
    const doc = (offers: string) => `<?xml version="1.0"?><yml_catalog><shop><categories><category id="2">Халаты</category></categories><offers>${offers}</offers></shop></yml_catalog>`;
    feed = doc(offer('H-M', 'M', 4) + offer('H-L', 'L', 2));
    const set = await sup.put('/api/supplier/import/feed').set('Origin', ORIGIN).send({ url: `${server.base}/feed.xml` });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const job = (await sup.get(`/api/supplier/import/${set.body.id}`)).body;
    expect(job).toMatchObject({ status: 'applied', totalRows: 2, errorRows: 0 });
    let p = await prisma.product.findFirstOrThrow({ include: { variants: true, media: true } });
    expect(p).toMatchObject({ source: 'yml', externalId: 'G1', description: 'Медицинский халат' });
    expect(p.variants.find((v) => v.sku === 'H-M')).toMatchObject({ weightG: 700, lengthMm: 300 });

    feed = doc(offer('H-M', 'M', 9));
    await sup.post('/api/supplier/import/feed/sync').set('Origin', ORIGIN);
    p = await prisma.product.findFirstOrThrow({ include: { variants: true, media: true } });
    expect(p.variants.find((v) => v.sku === 'H-M')!.stock).toBe(9);
    expect(p.variants.find((v) => v.sku === 'H-L')!.stock).toBe(0);

    // Синк прервал перезапуск сервера: недавний ещё считается идущим, а зависший не мешает следующему
    const stuck = await prisma.importJob.create({ data: { supplierId, source: 'yml', status: 'applying', feedUrl: `${server.base}/feed.xml`, fileName: 'YML-фид', autoApply: true } });
    const sync = async () => (await sup.post('/api/supplier/import/feed/sync').set('Origin', ORIGIN)).body as { id: string };
    expect((await sync()).id).toBe(stuck.id);
    await prisma.importJob.update({ where: { id: stuck.id }, data: { createdAt: new Date(Date.now() - 3 * 3_600_000) } });
    const next = await sync();
    expect(next.id).not.toBe(stuck.id);
    expect(await prisma.importJob.findUniqueOrThrow({ where: { id: next.id } })).toMatchObject({ status: 'applied' });
    expect(await prisma.importJob.findUniqueOrThrow({ where: { id: stuck.id } })).toMatchObject({ status: 'failed' });
  });

  it('SSRF: фид на внутренний адрес отклоняется', async () => {
    remoteFetchOptions.allowPrivate = false;
    try {
      const set = await sup.put('/api/supplier/import/feed').set('Origin', ORIGIN).send({ url: `${server.base}/feed.xml` });
      const job = (await sup.get(`/api/supplier/import/${set.body.id}`)).body;
      expect(job.status).toBe('failed');
      expect(job.failReason).toMatch(/внутренней сети/);
    } finally {
      remoteFetchOptions.allowPrivate = true;
    }
  });
});
