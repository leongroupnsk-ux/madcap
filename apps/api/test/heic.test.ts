import type { INestApplication } from '@nestjs/common';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { heicOptions, HEIC_UNREADABLE } from '../src/common/heic';
import { formatOf, photoToWebp } from '../src/common/images';
import { PrismaService } from '../src/common/prisma.service';
import { StorageService } from '../src/common/storage.service';
import { ImportService } from '../src/import/import.service';
import { MediaService } from '../src/products/media.service';
import { ORIGIN, PASSWORD, agent, bootApp, fileServer, jpeg, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

/**
 * Файлы сделаны на Mac (sips и ImageIO), это не снимки настоящего iPhone: проверить на них можно кодек, поворот, профиль
 * Display P3 и выбор основной картинки, но не всё, что пишет камера. На p3, turned и second — одна картинка 640×480:
 * слева вверху красный (sRGB 220, 20, 30), справа вверху синий (20, 60, 200), низ серый.
 */
const file = (name: string) => readFileSync(join(__dirname, 'fixtures/heic', `${name}.heic`));
const RED = [220, 20, 30];
const BLUE = [20, 60, 200];

async function pixel(image: Buffer, left: number, top: number) {
  return [...(await sharp(image).extract({ left, top, width: 1, height: 1 }).removeAlpha().raw().toBuffer())];
}
const near = (got: number[], want: number[]) => expect(Math.max(...got.map((v, i) => Math.abs(v - want[i]))), `${got} вместо ${want}`).toBeLessThanOrEqual(3);

/** AVIF с общей маркой mif1: стандарт её допускает, и по марке такой файл не отличить от HEIC */
async function avifWithCommonBrand() {
  const avif = await sharp(await jpeg(1, 500)).avif({ effort: 0 }).toBuffer();
  avif.write('mif1', 8, 'latin1');
  return avif;
}

afterEach(() => {
  Object.assign(heicOptions, { lib: 'libheif-js/wasm-bundle', timeoutMs: 20_000 });
  vi.restoreAllMocks();
});

describe('формат файла по содержимому', () => {
  it('различает фото, видео и всё остальное', async () => {
    const image = sharp(await jpeg(1, 64));
    expect(formatOf(await jpeg(1, 64))).toBe('jpeg');
    expect(formatOf(await image.clone().png().toBuffer())).toBe('png');
    expect(formatOf(await image.clone().webp().toBuffer())).toBe('webp');
    expect(formatOf(await image.clone().gif().toBuffer())).toBe('gif');
    expect(formatOf(await image.clone().tiff().toBuffer())).toBe('tiff');
    expect(formatOf(await image.clone().avif({ effort: 0 }).toBuffer())).toBe('avif');
    expect(formatOf(await avifWithCommonBrand())).toBe('avif');
    for (const name of ['p3', 'turned', 'second', '24mp', '48mp']) expect(formatOf(file(name)), name).toBe('heic');
    const ftyp = (...brands: string[]) => Buffer.concat([Buffer.from([0, 0, 0, 12 + brands.length * 4]), Buffer.from(`ftyp${brands[0]}\0\0\0\0${brands.slice(1).join('')}`)]);
    expect(formatOf(ftyp('isom', 'iso2', 'avc1', 'mp41'))).toBe('mp4');
    expect(formatOf(ftyp('mp42', 'hvc1'))).toBe('mp4');
    expect(formatOf(ftyp('qt  '))).toBe('mov');
    // Начала файла достаточно, чтобы не принять снимок за видео
    expect(formatOf(file('p3').subarray(0, 64))).not.toBe('mp4');
    for (const junk of ['', 'текст', '<svg xmlns="http://www.w3.org/2000/svg"/>', '%PDF-1.7']) expect(formatOf(Buffer.from(junk)), junk).toBeNull();
  });
});

describe('декодер HEIC', () => {
  it('цвета Display P3 переводятся в sRGB без сдвига', async () => {
    const out = await photoToWebp(file('p3'), 'нет');
    expect(await sharp(out).metadata()).toMatchObject({ format: 'webp', width: 640, height: 480 });
    near(await pixel(out, 100, 100), RED);
    near(await pixel(out, 540, 100), BLUE);
    near(await pixel(out, 320, 400), [128, 128, 128]);
  });

  it('снимок, сделанный боком, поворачивается один раз', async () => {
    const out = await photoToWebp(file('turned'), 'нет');
    expect(await sharp(out).metadata()).toMatchObject({ width: 640, height: 480 });
    near(await pixel(out, 100, 100), RED);
    near(await pixel(out, 540, 100), BLUE);
  });

  it('из нескольких картинок берётся основная, а не первая', async () => {
    // Первой в файле лежит зелёная 500×700, у основной есть миниатюра и карта HDR
    const out = await photoToWebp(file('second'), 'нет');
    expect(await sharp(out).metadata()).toMatchObject({ width: 640, height: 480 });
    near(await pixel(out, 100, 100), RED);
  });

  it('снимки 24 и 48 Мп принимаются', async () => {
    for (const name of ['24mp', '48mp']) {
      const out = await photoToWebp(file(name), 'нет');
      expect(await sharp(out).metadata(), name).toMatchObject({ width: 1600, height: 1200 });
      for (const [x, y] of [[0, 0], [1599, 0], [800, 600], [0, 1199], [1599, 1199]]) near(await pixel(out, x, y), [0x55, 0xaa, 0x99]);
    }
  });

  it('AVIF с общей маркой mif1 читает sharp, как и раньше', async () => {
    expect(await sharp(await photoToWebp(await avifWithCommonBrand(), 'нет')).metadata()).toMatchObject({ width: 500, height: 500 });
  });

  it('описания цвета в файле и в видеопотоке расходятся (снимки Sony) — картинка цела и принимается', async () => {
    const sony = file('p3');
    // Вместо профиля Display P3 — запись nclx: BT.709, ограниченный диапазон. В самом потоке указано другое
    const at = sony.indexOf('colrprof', 0, 'latin1') + 4;
    sony.write('nclx', at, 'latin1');
    Buffer.from([0, 1, 0, 1, 0, 1, 0]).copy(sony, at + 4);
    const out = await photoToWebp(sony, 'нет');
    expect(await sharp(out).metadata()).toMatchObject({ width: 640, height: 480 });
  });

  it('битый файл — 400 с советом', async () => {
    const cut = file('p3').subarray(0, 1000);
    // Заголовок цел, испорчены сами пиксели: отказывает уже декодер
    const noise = file('p3').fill(0x5a, 981);
    // Снимок iPhone из плиток: недостающие декодер закрасил бы зелёным и не сказал об этом
    const tiles = file('24mp').subarray(0, Math.round(file('24mp').length * 0.8));
    for (const bad of [cut, noise, tiles]) {
      const e = await photoToWebp(bad, 'нет').then(() => null, (err) => err);
      expect([e?.status, e?.message]).toEqual([400, HEIC_UNREADABLE]);
    }
  });

  it('не уложился во время — 429, поток остановлен, следующий файл обрабатывается', async () => {
    heicOptions.timeoutMs = 150;
    const started = Date.now();
    await expect(photoToWebp(file('48mp'), 'нет')).rejects.toMatchObject({ status: 429 });
    expect(Date.now() - started).toBeLessThan(600);
    heicOptions.timeoutMs = 20_000;
    await photoToWebp(file('p3'), 'нет');
  });

  it('очередь ограничена, и другие фото в ней не стоят', async () => {
    const order: string[] = [];
    const heic = Array.from({ length: 10 }, () => photoToWebp(file('24mp'), 'нет').then(() => order.push('heic')));
    const settled = Promise.allSettled(heic);
    await photoToWebp(await jpeg(), 'нет').then(() => order.push('jpeg'));
    const refused = (await settled).filter((r) => r.status === 'rejected').map((r) => r.reason);
    expect(refused.map((e) => [e.status, e.message])).toEqual(Array(2).fill([429, 'Сейчас загружают много фото — повторите через минуту']));
    expect(order.indexOf('jpeg')).toBeLessThan(2);
    // Очередь освободилась
    await photoToWebp(file('p3'), 'нет');
  });

  it('сломан сам декодер — это не вина файла: обычная ошибка, то есть 500', async () => {
    heicOptions.lib = 'libheif-js/no-such-file';
    const e = await photoToWebp(file('p3'), 'нет').catch((err) => err);
    expect(e).toBeInstanceOf(Error);
    expect(e.status).toBeUndefined();
    heicOptions.lib = 'sharp';
    await expect(photoToWebp(file('p3'), 'нет')).rejects.toThrow(/Декодер HEIC/);
  });
});

describe('HEIC через API', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let storage: StorageService;
  let buyer: Agent;
  const consent = (granted: boolean) => buyer.post('/api/me/consents').set('Origin', ORIGIN).send({ type: 'photos', granted });
  const post = (a: Agent, path: string, data: Buffer, contentType = 'application/octet-stream', filename = 'IMG_0001.HEIC') => a.post(path).set('Origin', ORIGIN).attach('file', data, { filename, contentType });
  const profilePhoto = (data = file('p3'), contentType?: string) => post(buyer, '/api/me/photos', data, contentType);
  async function profileFiles() {
    const { id } = await prisma.user.findFirstOrThrow({ where: { role: 'buyer' } });
    const dir = storage.localPath(`private/profiles/${id}`);
    return existsSync(dir) ? readdirSync(dir) : [];
  }

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
    storage = app.get(StorageService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    buyer = await makeUser(app, 'buyer@example.ru');
    await consent(true).expect(200);
  });

  it('фото анкеты: без типа и с неверным типом', async () => {
    for (const type of ['application/octet-stream', 'image/heic', 'image/jpeg']) expect((await profilePhoto(file('p3'), type)).status, type).toBe(201);
    const { photos } = (await buyer.get('/api/me/profile')).body;
    expect(photos).toHaveLength(3);
    near(await pixel((await buyer.get(photos[0].url).buffer(true)).body, 100, 100), RED);
    const bad = await profilePhoto(file('p3').subarray(0, 1000));
    expect([bad.status, bad.body.message]).toEqual([400, HEIC_UNREADABLE]);
    expect((await profilePhoto(Buffer.from('текст'), 'image/heic')).status).toBe(400);
  });

  it('сбой декодера виден как 500', async () => {
    heicOptions.lib = 'libheif-js/no-such-file';
    expect((await profilePhoto()).status).toBe(500);
  });

  it('фото отзыва', async () => {
    const res = await post(buyer, '/api/me/reviews/photos', file('turned'));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    near(await pixel(await storage.read(res.body.key), 100, 100), RED);
    const bad = await post(buyer, '/api/me/reviews/photos', Buffer.from('текст'), 'image/jpeg');
    expect([bad.status, bad.body.message]).toEqual([400, 'Нужно изображение JPG, PNG, WebP или HEIC']);
  });

  it('файл больше предела — по-русски и с числом', async () => {
    const big = Buffer.concat([await jpeg(), Buffer.alloc(10 * 1048576)]);
    for (const path of ['/api/me/photos', '/api/me/reviews/photos']) {
      const res = await post(buyer, path, big);
      expect([res.status, res.body.message], path).toEqual([413, 'Фото больше 10 МБ. Сделайте снимок в обычном режиме или отправьте скриншот.']);
    }
  });

  it('согласие отозвали или аккаунт удалили во время обработки — ни записи, ни файла', async () => {
    const put = storage.put.bind(storage);
    const during = (act: () => Promise<unknown>) =>
      vi.spyOn(storage, 'put').mockImplementationOnce(async (key, data) => {
        await put(key, data);
        await act();
      });
    during(() => consent(false).expect(200));
    expect((await profilePhoto()).status).toBe(403);
    expect(await prisma.profilePhoto.count()).toBe(0);
    expect(await profileFiles()).toEqual([]);

    await consent(true).expect(200);
    during(() => buyer.post('/api/me/delete').set('Origin', ORIGIN).send({ password: PASSWORD }).expect(200));
    expect((await profilePhoto()).status).toBe(403);
    expect(await prisma.profilePhoto.count()).toBe(0);
    expect(await profileFiles()).toEqual([]);
  });

  it('отзыв согласия одновременно с загрузкой: фото без согласия не остаётся', async () => {
    const data = await jpeg();
    for (let round = 0; round < 8; round++) {
      await consent(true).expect(200);
      const upload = profilePhoto(data).then((r) => r);
      await new Promise((r) => setTimeout(r, round * 8));
      await Promise.all([upload, consent(false).expect(200)]);
      expect(await prisma.profilePhoto.count(), `круг ${round}`).toBe(0);
      expect(await profileFiles(), `круг ${round}`).toEqual([]);
    }
  });

  it('одновременные загрузки не обходят предел в 4 фото', async () => {
    const data = await jpeg();
    const res = await Promise.all(Array.from({ length: 7 }, () => profilePhoto(data)));
    expect(res.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 400, 400, 400]);
    expect(await prisma.profilePhoto.count()).toBe(4);
    expect(await profileFiles()).toHaveLength(4);
  });

  describe('товары', () => {
    let sup: Agent;
    let productId: string;
    let remote: Awaited<ReturnType<typeof fileServer>>;

    beforeAll(async () => {
      const at = (type: string, body: Buffer | string) => async () => ({ type, body });
      remote = await fileServer({ '/a.heic': at('application/octet-stream', file('p3')), '/b.heic': at('', file('turned')), '/page': at('text/html', '<html></html>'), '/zip': at('application/octet-stream', 'PK') });
    });
    afterAll(() => remote.close());
    beforeEach(async () => {
      const made = await makeSupplier(app, await makeUser(app, 'admin@example.ru', 'admin'), 'owner@sup.ru', '7707083893');
      sup = made.agent;
      const [category, brand] = [await prisma.category.findFirstOrThrow({ where: { slug: 'kostyumy' } }), await prisma.brand.create({ data: { name: 'МедТекс', slug: 'medteks' } })];
      productId = (await prisma.product.create({ data: { supplierId: made.supplierId, brandId: brand.id, categoryId: category.id, title: 'Костюм', slug: 'kostyum', gender: 'unisex' } })).id;
    });

    it('загрузка: тип не важен, видео от фото отличается по содержимому', async () => {
      const path = `/api/supplier/products/${productId}/media`;
      const ok = await post(sup, path, file('p3'));
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(ok.body.media).toEqual([expect.objectContaining({ type: 'photo', width: 640, height: 480 })]);
      expect((await post(sup, path, file('turned'), 'video/mp4')).status).toBe(201);
      const text = await post(sup, path, Buffer.from('текст'), 'image/heic');
      expect([text.status, text.body.message]).toEqual([400, 'Поддерживаются фото JPG, PNG, WebP, HEIC и видео mp4, mov']);
      // Снимок без типа тяжелее 8 МБ не читается в память
      const big = await post(sup, path, Buffer.concat([file('p3'), Buffer.alloc(8 * 1048576)]));
      expect([big.status, big.body.message]).toEqual([400, 'Фото больше 8 МБ']);
    });

    it('обложка статьи', async () => {
      const res = await post(sup, '/api/supplier/content/image', file('p3'));
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    });

    it('фото по ссылке: двоичный файл и ответ без типа принимаются, страница — нет', async () => {
      const media = app.get(MediaService);
      for (const path of ['/a.heic', '/b.heic']) expect(await media.addPhotoFromUrl(productId, remote.base + path), path).toMatchObject({ type: 'photo', width: 640, height: 480 });
      await expect(media.addPhotoFromUrl(productId, `${remote.base}/page`)).rejects.toThrow('неподходящий тип файла (text/html)');
      await expect(media.addPhotoFromUrl(productId, `${remote.base}/zip`)).rejects.toMatchObject({ status: 400 });
    });

    it('импорт: занятый декодер — повод повторить, а не потерять фото', async () => {
      heicOptions.timeoutMs = 1;
      const imports = app.get(ImportService) as unknown as { fetchPhoto(d: object, last: boolean): Promise<void> };
      const job = await prisma.importJob.create({ data: { supplierId: (await prisma.supplier.findFirstOrThrow()).id, source: 'yml' } });
      const task = { jobId: job.id, productId, url: `${remote.base}/a.heic`, index: 0 };
      await expect(imports.fetchPhoto(task, false)).rejects.toMatchObject({ status: 429 });
      await imports.fetchPhoto(task, true);
      const { photoErrors } = await prisma.importJob.findUniqueOrThrow({ where: { id: job.id } });
      expect(photoErrors).toEqual([expect.objectContaining({ message: `${task.url} — Сейчас загружают много фото — повторите через минуту` })]);
    });

    it('импорт: сломанный декодер — повторы, запись в отчёт и неудавшаяся задача, то есть тревога', async () => {
      heicOptions.lib = 'libheif-js/no-such-file';
      const imports = app.get(ImportService) as unknown as { fetchPhoto(d: object, last: boolean): Promise<void> };
      const job = await prisma.importJob.create({ data: { supplierId: (await prisma.supplier.findFirstOrThrow()).id, source: 'yml' } });
      const task = { jobId: job.id, productId, url: `${remote.base}/a.heic`, index: 0 };
      const errors = async () => (await prisma.importJob.findUniqueOrThrow({ where: { id: job.id } })).photoErrors;
      await expect(imports.fetchPhoto(task, false)).rejects.toThrow();
      expect(await errors()).toEqual([]);
      await expect(imports.fetchPhoto(task, true)).rejects.toThrow();
      expect(await errors()).toEqual([expect.objectContaining({ message: `${task.url} — не удалось обработать` })]);
    });
  });
});
