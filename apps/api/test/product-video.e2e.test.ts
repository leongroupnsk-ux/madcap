import type { INestApplication } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobsService } from '../src/common/jobs.service';
import { PrismaService } from '../src/common/prisma.service';
import { StorageService } from '../src/common/storage.service';
import { uploadDir } from '../src/common/upload';
import { MediaService } from '../src/products/media.service';
import { planOf, readVideo, type VideoInfo } from '../src/products/video';
import { ORIGIN, agent, bootApp, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

/** Видео товара (Ж9): что бы ни загрузил поставщик, покупатель получает ролик, который открывает iPhone */
describe('видео товара', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let storage: StorageService;
  let admin: Agent;
  let sup: Agent;
  let product: { id: string; slug: string };
  const dir = mkdtempSync(join(tmpdir(), 'aesc-clips-'));

  const SOUND = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1'];
  const H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
  const HEVC = ['-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=none'];
  const AAC = ['-c:a', 'aac'];
  const FAST = ['-movflags', '+faststart'];
  /** Ролик на секунду; имя — с расширением, по нему ffmpeg выбирает контейнер */
  const clip = (name: string, args: string[], { size = '64x64', input = SOUND } = {}) => {
    const out = join(dir, name);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=10:d=1`, ...input, ...args, '-strict', '-2', '-y', out]);
    return out;
  };
  const upload = (file: string, type = 'video/mp4') => sup.post(`/api/supplier/products/${product.id}/media`).set('Origin', ORIGIN).attach('file', file, { contentType: type });
  const row = (id: string) => prisma.productMedia.findUniqueOrThrow({ where: { id } });
  const added = async (file: string, type?: string) => {
    const res = await upload(file, type);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return row(res.body.media.at(-1).id);
  };
  /** Ролик уже лежал на сайте до появления проверки */
  const old = async (file: string) => {
    const m = await added(file);
    const storageKey = `public/products/${product.id}/old-${m.id}.mp4`;
    await storage.putFile(storageKey, file);
    await storage.remove(m.storageKey);
    return prisma.productMedia.update({ where: { id: m.id }, data: { id: randomUUID(), storageKey, videoState: null, approved: true } });
  };
  const info = async (key: string) => (await readVideo(storage.localPath(key)))!;
  const files = () => readdirSync(storage.localPath(`public/products/${product.id}`)).sort();
  const names = (...keys: (string | null)[]) => keys.map((k) => k!.split('/').at(-1)).sort();
  const shown = async () => ((await agent(app).get(`/api/catalog/products/${product.slug}`).expect(200)).body.media as { id: string; url: string; posterUrl: string | null }[]);
  const binary = (res: NodeJS.ReadableStream, done: (e: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  };
  /** Дорожка видео без контейнера: одинаковая — значит, картинку не пережимали */
  const picture = (file: string) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'md5', '-']).toString();
  /** ffmpeg или ffprobe, который ведёт себя как сказано; другая программа остаётся настоящей */
  const withTool = async (tool: 'ffmpeg' | 'ffprobe', script: string, work: () => Promise<void>) => {
    const fake = mkdtempSync(join(dir, 'bin-'));
    writeFileSync(join(fake, tool), `#!/bin/sh\n${script}\n`);
    chmodSync(join(fake, tool), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${fake}${delimiter}${path}`;
    try {
      await work();
    } finally {
      process.env.PATH = path;
    }
  };
  /** Проверка, которую очередь запускает каждые десять минут, — через days суток от настоящего времени */
  const sweep = async (days = 0) => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + days * 86_400_000 });
    try {
      await app.get(MediaService).sweepVideos();
    } finally {
      vi.useRealTimers();
    }
  };
  const bell = async () => (await sup.get('/api/supplier/notifications').expect(200)).body.items as { event: string; title: string; body: string; link: string }[];

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
    storage = app.get(StorageService);
  });
  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    await resetDb(app);
    admin = await makeUser(app, 'admin@example.ru', 'admin');
    const s = await makeSupplier(app, admin, 'owner@sup.ru', '7707083893');
    sup = s.agent;
    await prisma.supplier.update({ where: { id: s.supplierId }, data: { payoutStatus: 'active' } });
    const brand = await prisma.brand.create({ data: { name: 'МедТекс', slug: 'medteks' } });
    const category = await prisma.category.findFirstOrThrow({ where: { slug: 'kostyumy' } });
    const color = await prisma.color.findFirstOrThrow();
    product = await prisma.product.create({
      data: {
        supplierId: s.supplierId, brandId: brand.id, categoryId: category.id, title: 'Костюм', slug: `kostyum-${Date.now()}`, moderationStatus: 'published', publishedAt: new Date(),
        variants: { create: { sku: 'K-M', size: 'M', colorId: color.id, price: 400_000, stock: 3 } },
      },
      select: { id: true, slug: true },
    });
  });

  it('ролик уже подходит: файл остаётся как есть, готов сразу, с постером', async () => {
    const file = clip('good.mp4', [...H264, ...AAC, ...FAST]);
    const m = await added(file);
    expect(m).toMatchObject({ videoState: 'ready', storageKey: expect.stringMatching(`^public/products/${product.id}/[0-9a-f-]{36}\\.mp4$`), width: 64, height: 64 });
    expect(readFileSync(storage.localPath(m.storageKey)).equals(readFileSync(file))).toBe(true);
    expect(files()).toEqual(names(m.storageKey, m.posterKey));
    // Без звука — тоже
    expect(await added(clip('silent.mp4', [...H264, ...FAST], { input: [] }))).toMatchObject({ videoState: 'ready' });
  });

  it.each([
    ['описание в конце файла', 'tail.mp4', [...H264, ...AAC], 'remux'],
    ['MOV, H.264 и звук без сжатия', 'pcm.mov', [...H264, '-c:a', 'pcm_s16le'], 'remux'],
    ['MOV с HEVC, как снимает iPhone', 'iphone.mov', [...HEVC, '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', ...AAC], 'encode'],
    ['HEVC с тегом hev1', 'hev1.mp4', [...HEVC, '-pix_fmt', 'yuv420p', '-tag:v', 'hev1', ...AAC, ...FAST], 'encode'],
    ['H.264 10 бит', 'ten.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p10le', ...AAC, ...FAST], 'encode'],
    ['H.264 4:2:2', 'yuv422.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv422p', ...AAC, ...FAST], 'encode'],
    ['VP9 и Opus', 'vp9.mp4', ['-c:v', 'libvpx-vp9', '-cpu-used', '8', '-c:a', 'libopus', ...FAST], 'encode'],
    ['ролик частями', 'parts.mp4', [...H264, ...AAC, '-movflags', '+frag_keyframe+empty_moov'], 'remux'],
  ])('%s → H.264 и AAC в MP4 с описанием в начале, под новым адресом', async (_, name, args, how) => {
    const file = clip(name, args);
    const m = await added(file, name.endsWith('.mov') ? 'video/quicktime' : 'video/mp4');
    const made = await info(m.storageKey);
    expect(planOf(made)).toEqual({ copyVideo: true, copyAudio: true, ready: true });
    expect(made).toMatchObject({ video: { codec_name: 'h264', codec_tag_string: 'avc1', pix_fmt: 'yuv420p' }, audio: { codec_name: 'aac' }, mov: false, headFirst: true });
    expect(made.durationS).toBeGreaterThan(0.9);
    expect(m.videoState).toBe('ready');
    // Прежний адрес браузеры запомнили навсегда: у преобразованного он другой, а прежний файл удалён
    expect(m.storageKey).toMatch(/\.mp4$/);
    expect(m.storageKey).not.toContain(m.id);
    expect(files()).toEqual(names(m.storageKey, m.posterKey));
    expect(picture(storage.localPath(m.storageKey)) === picture(file)).toBe(how === 'remux');
  });

  it('4K стоя → не больше 1080p, HDR → обычные цвета, место съёмки не попадает на сайт', async () => {
    const hdr = ['-vf', 'format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv'];
    const big = await info((await added(clip('big.mov', [...HEVC, ...hdr, '-tag:v', 'hvc1', ...AAC], { size: '2160x3840' }), 'video/quicktime')).storageKey);
    expect(big.video).toMatchObject({ width: 1080, height: 1920, pix_fmt: 'yuv420p', color_transfer: 'bt709' });
    expect(big.video.level).toBeLessThanOrEqual(42);
    // Нечётная сторона: H.264 такую не принимает
    expect((await info((await added(clip('odd.mp4', ['-c:v', 'libvpx-vp9', '-cpu-used', '8', '-pix_fmt', 'yuv444p', ...AAC], { size: '65x131' }))).storageKey)).video).toMatchObject({ width: 64, height: 130 });

    await prisma.productMedia.deleteMany();
    const place = clip('place.mp4', [...H264, ...AAC, ...FAST, '-metadata', 'location=+55.7558+037.6173/']);
    expect((await readVideo(place))!.geo).toBe(true);
    const m = await added(place);
    expect((await info(m.storageKey)).geo).toBe(false);
    expect(readFileSync(storage.localPath(m.storageKey)).includes('+55.7558')).toBe(false);
  }, 60_000);

  it('снятое боком остаётся повёрнутым, когда картинку не пережимают', async () => {
    const flat = clip('flat.mp4', [...H264, ...AAC], { size: '128x64' });
    const turned = join(dir, 'turned.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-display_rotation', '90', '-i', flat, '-c', 'copy', '-y', turned]);
    const angle = (file: string) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream_side_data=rotation', '-of', 'csv=p=0', file]).toString().trim();
    expect(Number.parseInt(angle(turned))).toBe(90);
    expect(angle(storage.localPath((await added(turned)).storageKey))).toBe(angle(turned));
  });

  it('файл отдаётся частями — без этого iPhone ролик не начнёт; сжатие к нему не применяется', async () => {
    const m = await added(clip('range.mp4', [...H264, ...AAC]));
    await prisma.productMedia.update({ where: { id: m.id }, data: { approved: true } });
    const [video] = await shown();
    const data = readFileSync(storage.localPath(m.storageKey));
    const n = data.length;
    for (const [range, from, to] of [['0-1', 0, 1], ['100-299', 100, 299], [`${n - 50}-`, n - 50, n - 1], ['-70', n - 70, n - 1]] as const) {
      const res = await agent(app).get(video!.url).set('Range', `bytes=${range}`).set('Accept-Encoding', 'gzip, br').buffer(true).parse(binary);
      expect(res.status, range).toBe(206);
      expect(res.headers, range).toMatchObject({ 'content-range': `bytes ${from}-${to}/${n}`, 'content-length': String(to - from + 1), 'content-type': 'video/mp4', 'accept-ranges': 'bytes' });
      expect(res.headers['content-encoding'], range).toBeUndefined();
      expect(data.subarray(from, to + 1).equals(res.body as Buffer), range).toBe(true);
    }
    expect((await agent(app).get(video!.posterUrl!)).headers['content-type']).toBe('image/webp');
  });

  it('пока ролик готовится, покупатель его не видит, а поставщик и модератор — видят', async () => {
    const m = await added(clip('wait.mp4', [...H264, ...AAC, ...FAST]));
    await prisma.productMedia.update({ where: { id: m.id }, data: { approved: true } });
    expect((await shown()).map((x) => x.id)).toEqual([m.id]);
    for (const videoState of ['processing', 'failed'] as const) {
      await prisma.productMedia.update({ where: { id: m.id }, data: { videoState } });
      expect(await shown(), videoState).toEqual([]);
      expect((await sup.get(`/api/supplier/products/${product.id}`)).body.media, videoState).toMatchObject([{ id: m.id, videoState }]);
      expect((await admin.get(`/api/admin/moderation/products/${product.id}`)).body.live.media, videoState).toMatchObject([{ id: m.id, videoState }]);
    }
  });

  it('повреждённый ролик: загрузка проходит, поставщик видит, что обработать не вышло, покупатель — ничего; ролик можно убрать', async () => {
    const broken = join(dir, 'broken.mp4');
    const data = readFileSync(clip('whole.mp4', ['-c:v', 'libvpx-vp9', '-cpu-used', '8', ...AAC, ...FAST]));
    // Описание цело, а кадры стёрты: понятно это становится только при обработке
    writeFileSync(broken, data.fill(0, data.indexOf('mdat') + 4));
    const m = await added(broken);
    expect(m).toMatchObject({ videoState: 'failed', posterKey: null });
    expect(readFileSync(storage.localPath(m.storageKey)).equals(readFileSync(broken))).toBe(true);
    await prisma.productMedia.update({ where: { id: m.id }, data: { approved: true } });
    expect(await shown()).toEqual([]);
    expect(files()).toEqual(names(m.storageKey));
    // Открывать карточку, чтобы об этом узнать, не нужно
    const told = [{ event: 'moderation', title: 'Видео товара «Костюм» не удалось обработать', body: 'Файл повреждён или записан в формате, который мы не умеем обрабатывать. Покупатели его не видят. Уберите его в карточке товара и загрузите другой файл.', link: `/supplier/products/${product.id}` }];
    expect(await bell()).toMatchObject(told);
    // Повторно такой не берём — и не пишем
    await sweep(30);
    expect(await row(m.id)).toMatchObject({ videoState: 'failed' });
    expect(await bell()).toMatchObject(told);

    await app.get(MediaService).deleteMedia([m.id]);
    expect(files()).toEqual([]);
  });

  const TROUBLE = [
    // По истечении срока ffprobe останавливают этим же сигналом
    ['ffprobe не ответил в срок', 'ffprobe', 'kill -TERM $$'],
    ['система остановила ffmpeg: не хватило памяти', 'ffmpeg', 'kill -9 $$'],
    ['ffmpeg не получил память', 'ffmpeg', 'echo "Error while opening encoder: Cannot allocate memory" >&2; exit 1'],
    ['кончилось место на диске', 'ffmpeg', 'echo "av_interleaved_write_frame(): No space left on device" >&2; exit 228'],
    ['папка с файлами не подключена', 'ffprobe', 'echo "old.mp4: No such file or directory" >&2; exit 1'],
  ] as const;
  it.each(TROUBLE)('сбой сервера — не вина файла (%s): прежний ролик остаётся на витрине, новый — в работе', async (_, tool, script) => {
    const seen = await old(clip('seen.mp4', ['-c:v', 'libvpx-vp9', '-cpu-used', '8', ...AAC]));
    const file = clip('fresh.mp4', [...H264, '-c:a', 'pcm_s16le', '-f', 'mov']);
    let fresh = '';
    await withTool('ffmpeg', 'kill -9 $$', async () => void (fresh = (await added(file)).id));
    await withTool(tool, script, async () => {
      for (const day of [0, 1, 2]) await sweep(day);
    });
    expect(await row(seen.id)).toEqual(seen);
    expect((await shown()).map((m) => m.id)).toEqual([seen.id]);
    expect(await row(fresh)).toMatchObject({ videoState: 'processing' });
    expect(await bell()).toEqual([]);
    expect(readdirSync(uploadDir).filter((n) => n.endsWith('.mp4'))).toEqual([]);

    // Сервер освободился: в те же сутки не пробуем, потом — доводим до конца
    await sweep(2);
    expect(await row(seen.id)).toEqual(seen);
    await sweep(3);
    for (const id of [seen.id, fresh]) expect(await row(id)).toMatchObject({ videoState: 'ready', posterKey: expect.any(String) });
  });

  it('один и тот же ролик не преобразуем без конца: раз в сутки и не больше девяти попыток, остальных он не задерживает', async () => {
    const log = join(dir, `runs-${Date.now()}`);
    const runs = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').length - 1 : 0);
    const heavy = clip('heavy.mp4', ['-c:v', 'libvpx-vp9', '-cpu-used', '8', ...AAC]);
    const seen = await old(heavy);
    await withTool('ffmpeg', `echo run >> '${log}'; kill -9 $$`, async () => {
      const fresh = (await added(heavy)).id;
      expect(runs()).toBe(1);
      for (let day = 0; day < 30; day++) for (let n = 0; n < 3; n++) await sweep(day);
      expect(runs()).toBe(9 + 9);
      // Новый покупатели так и не увидели — поставщик узнаёт об этом один раз. Прежний виден, как раньше, и говорить не о чем
      expect(await row(fresh)).toMatchObject({ videoState: 'failed' });
      expect(await bell()).toMatchObject([{ title: 'Видео товара «Костюм» не удалось обработать', body: expect.stringContaining('Сервер несколько раз пробовал его подготовить и не справился.'), link: `/supplier/products/${product.id}` }]);
      expect(await row(seen.id)).toEqual(seen);
      expect((await shown()).map((m) => m.id)).toEqual([seen.id]);

      // За раз — десять роликов; те, что ждут своих суток, мест среди них не занимают
      await prisma.productMedia.createMany({ data: Array.from({ length: 12 }, () => ({ productId: product.id, type: 'video' as const, storageKey: seen.storageKey })) });
      await sweep();
      expect(runs()).toBe(18 + 10);
      await sweep();
      expect(runs()).toBe(18 + 12);
    });
  }, 60_000);

  it('попытка засчитана до начала работы: ролик, из-за которого останавливается сам API, не берём снова каждые десять минут', async () => {
    const log = join(dir, `starts-${Date.now()}`);
    await old(clip('stop.mp4', ['-c:v', 'libvpx-vp9', '-cpu-used', '8', ...AAC]));
    await withTool('ffmpeg', `echo run >> '${log}'; exec sleep 1`, async () => {
      const first = app.get(MediaService).sweepVideos();
      await vi.waitFor(() => expect(existsSync(log)).toBe(true), { timeout: 15_000 });
      await app.get(MediaService).sweepVideos();
      await first;
    });
    expect(readFileSync(log, 'utf8')).toBe('run\n');
  });

  it('загрузить не вышло, потому что сервер занят, — так и говорим: файл ни при чём', async () => {
    const file = clip('good.mp4', [...H264, ...AAC, ...FAST]);
    await withTool('ffprobe', 'kill -TERM $$', async () => {
      const res = await upload(file);
      expect(res.status).toBe(503);
      expect(res.body.message).toBe('Сервер сейчас занят и не смог проверить видео. Загрузите его ещё раз через несколько минут.');
    });
    expect(await prisma.productMedia.count()).toBe(0);
  });

  it('задача не встала в очередь: постер готового ролика делает проверка', async () => {
    vi.spyOn(app.get(JobsService), 'enqueue').mockRejectedValueOnce(new Error('Redis недоступен'));
    const m = await added(clip('good.mp4', [...H264, ...AAC, ...FAST]));
    expect(m).toMatchObject({ videoState: 'ready', posterKey: null });
    await sweep();
    expect(await row(m.id)).toEqual({ ...m, posterKey: m.storageKey.replace('.mp4', '_poster.webp') });
  });

  it('недоделанное перезапуском убирает проверка, а не следующий перезапуск; свежее не трогает', async () => {
    const [left, now] = ['left', 'now'].map((n) => join(uploadDir, `${n}-${Date.now()}.mp4`));
    for (const file of [left!, now!]) appendFileSync(file, 'часть ролика');
    utimesSync(left!, new Date(), new Date(Date.now() - 2 * 3_600_000));
    await sweep();
    expect([existsSync(left!), existsSync(now!)]).toEqual([false, true]);
    rmSync(now!);
  });

  it('ролик, который не вышел, места не занимает: вместо него можно загрузить другой, не дожидаясь модератора', async () => {
    const good = clip('good.mp4', [...H264, ...AAC, ...FAST]);
    const [first, second] = [await added(good), await added(good)];
    expect((await upload(good)).body.message).toBe('Не больше 2 видео');
    await prisma.productMedia.updateMany({ data: { approved: true } });
    await prisma.productMedia.update({ where: { id: second.id }, data: { videoState: 'failed' } });
    // Форма убрала его и ждёт модератора: запись и файл ещё на месте
    const { media, variants, ...card } = (await sup.get(`/api/supplier/products/${product.id}`).expect(200)).body;
    const body = { ...card, variants: variants.map((v: object) => ({ ...v, weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 50 })), media: { order: [first.id], mainId: null } };
    expect(media).toHaveLength(2);
    expect((await sup.put(`/api/supplier/products/${product.id}`).set('Origin', ORIGIN).send(body)).body).toMatchObject({ revision: { status: 'pending' }, media: [{ id: first.id }] });
    const res = await upload(good);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.media.map((m: { id: string }) => m.id)).toEqual([first.id, expect.not.stringContaining(second.id)]);
    expect((await upload(good)).body.message).toBe('Не больше 2 видео');
  });

  it('поставщик убрал ролик сам, и правка ждёт модератора: просить убрать его не нужно', async () => {
    const good = await added(clip('good.mp4', [...H264, ...AAC, ...FAST]));
    const approved = await old(clip('vp9.mp4', ['-c:v', 'libvpx-vp9', '-cpu-used', '8', ...AAC]));
    await prisma.productMedia.update({ where: { id: good.id }, data: { approved: true } });
    // Загружен, но на витрине ещё не был
    const fresh = await prisma.productMedia.create({ data: { productId: product.id, type: 'video', storageKey: `public/products/${product.id}/fresh.mp4`, position: 300, videoState: 'processing' } });
    for (const m of [approved, fresh]) await storage.put(m.storageKey, Buffer.from('не видео'));
    const { media: _, variants, ...card } = (await sup.get(`/api/supplier/products/${product.id}`).expect(200)).body;
    const body = { ...card, variants: variants.map((v: object) => ({ ...v, weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 50 })), media: { order: [good.id], mainId: null } };
    expect((await sup.put(`/api/supplier/products/${product.id}`).set('Origin', ORIGIN).send(body)).body).toMatchObject({ revision: { status: 'pending' }, media: [{ id: good.id }] });
    await sweep();
    // Записи и файлы остаются до решения модератора: соседняя вкладка могла загрузить их только что
    for (const m of [approved, fresh]) expect(await row(m.id)).toMatchObject({ videoState: 'failed', storageKey: m.storageKey });
    expect(await bell()).toEqual([]);
  });

  it('прежний ролик крупнее 4K: поставщику названа настоящая причина, два исполнителя сообщают один раз', async () => {
    const m = await old(clip('small.mp4', [...H264, ...AAC, ...FAST]));
    await storage.putFile(m.storageKey, clip('huge.mp4', [...H264, '-frames:v', '1'], { size: '5120x2880' }));
    const service = app.get(MediaService) as unknown as { prepareVideo(id: string): Promise<void> };
    await Promise.all([service.prepareVideo(m.id), service.prepareVideo(m.id)]);
    expect(await row(m.id)).toMatchObject({ videoState: 'failed' });
    expect((await bell()).map((n) => n.body)).toEqual(['Слишком большое разрешение: 5120×2880, можно до 4K (3840×2160). Покупатели его не видят. Уберите его в карточке товара и загрузите другой файл.']);
  });

  it('загруженные раньше: видны как прежде, проверка приводит их в порядок один раз', async () => {
    const good = await old(clip('old-good.mp4', [...H264, ...AAC, ...FAST]));
    const bad = await old(clip('old-vp9.mp4', ['-c:v', 'libvpx-vp9', '-cpu-used', '8', '-c:a', 'libopus']));
    expect((await shown()).map((m) => m.id).sort()).toEqual([good.id, bad.id].sort());

    await app.get(MediaService).sweepVideos();
    expect(await row(good.id)).toEqual({ ...good, videoState: 'ready' });
    const now = await row(bad.id);
    expect(now).toMatchObject({ videoState: 'ready', approved: true, posterKey: bad.posterKey, position: bad.position });
    expect(now.storageKey).not.toBe(bad.storageKey);
    expect(planOf(await info(now.storageKey)).ready).toBe(true);
    expect(files()).toEqual(names(good.storageKey, good.posterKey, now.storageKey, now.posterKey));
    expect((await shown()).find((m) => m.id === bad.id)!.url).toBe(storage.publicUrl(now.storageKey));

    await app.get(MediaService).sweepVideos();
    expect(await row(bad.id)).toEqual(now);
    expect(await row(good.id)).toEqual({ ...good, videoState: 'ready' });
  });

  it('ролик убрали, пока он преобразовывался: новый файл не остаётся на диске', async () => {
    const m = await old(clip('gone.mp4', ['-c:v', 'libvpx-vp9', '-cpu-used', '8', ...AAC]));
    const put = storage.putFile.bind(storage);
    storage.putFile = async (key, source) => {
      await put(key, source);
      await app.get(MediaService).deleteMedia([m.id]);
    };
    try {
      await app.get(MediaService).sweepVideos();
    } finally {
      storage.putFile = put;
    }
    expect(await prisma.productMedia.count()).toBe(0);
    expect(files()).toEqual([]);
  });

  it('не видео, слишком большой кадр и чужой товар — отказ с понятной причиной', async () => {
    const text = join(dir, 'text.mov');
    writeFileSync(text, 'не видео');
    expect((await upload(text, 'video/quicktime')).body.message).toBe('Поддерживаются фото JPG, PNG, WebP, HEIC и видео mp4, mov');
    const head = join(dir, 'head.mov');
    writeFileSync(head, Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypqt  \0\0\0\0qt  ')]));
    expect((await upload(head, 'video/quicktime')).body.message).toBe('Не удалось прочитать видео. Нужен файл mp4 или mov.');
    expect((await upload(clip('sound.mov', ['-map', '1:a', ...AAC]), 'video/quicktime')).body.message).toBe('В файле нет видео. Нужен mp4 или mov с видеодорожкой.');
    expect((await upload(clip('huge.mp4', [...H264, '-frames:v', '1'], { size: '5120x2880' }))).body.message).toBe('Слишком большое разрешение: 5120×2880, можно до 4K (3840×2160)');
    expect(await prisma.productMedia.count()).toBe(0);

    const other = await makeSupplier(app, admin, 'other@sup.ru', '7736050003');
    sup = other.agent;
    expect((await upload(clip('good.mp4', [...H264, ...AAC, ...FAST]))).status).toBe(404);
  });

  it('что считаем готовым: кодек, профиль, уровень и размер', () => {
    const base: VideoInfo = { video: { index: 0, codec_type: 'video', codec_name: 'h264', codec_tag_string: 'avc1', profile: 'High', level: 42, pix_fmt: 'yuv420p', width: 1080, height: 1920 }, audio: null, durationS: 1, mov: false, geo: false, headFirst: true };
    const plan = (video: Partial<VideoInfo['video']>) => planOf({ ...base, video: { ...base.video, ...video } });
    expect(plan({})).toEqual({ copyVideo: true, copyAudio: true, ready: true });
    for (const v of [{ codec_name: 'av1', profile: 'Main' }, { level: 51 }, { level: -99 }, { profile: 'High 10' }, { width: 3840, height: 2160 }]) expect(plan(v), JSON.stringify(v)).toMatchObject({ copyVideo: false, ready: false });
    // Параметры кодека внутри кадров (avc3) Safari не понимает: картинка та же, меняется только метка
    expect(plan({ codec_tag_string: 'avc3' })).toEqual({ copyVideo: true, copyAudio: true, ready: false });
  });
});
