import type { INestApplication } from '@nestjs/common';
import { Queue } from 'bullmq';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { AlertService } from '../src/common/alert.service';
import { formatOf } from '../src/common/images';
import { JobsService } from '../src/common/jobs.service';
import { PHOTO_HEAD, PhotoUnreadable, decryptPhoto, encryptPhoto, keyIdOf, parsePhotoKeys, type PhotoKey } from '../src/common/photo-crypto';
import { PrismaService } from '../src/common/prisma.service';
import { StorageService } from '../src/common/storage.service';
import { assertProductionConfig, config, photoKeysFrom } from '../src/config';
import { photoFile } from '../src/me/photo-file';
import { PrivacyService } from '../src/me/privacy.service';
import { ORIGIN, PASSWORD, bootApp, jpeg, makeUser, resetDb, type Agent } from './helpers';

// Запись на диск в одном тесте портится, в остальных — настоящая
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

const REPO = resolve(__dirname, '../../..');
const newKey = (id: string): PhotoKey => ({ id, secret: randomBytes(32) });
const own = structuredClone(config.photoKeys).map((k) => ({ id: k.id, secret: Buffer.from(k.secret) }));

/** Картинка с шумом: у ровной заливки WebP — сотня байтов, и искать её куски на диске было бы не в чем */
const noisy = () => sharp(randomBytes(300 * 300 * 3), { raw: { width: 300, height: 300, channels: 3 } }).jpeg().toBuffer();

describe('фото покупателей на диске зашифрованы', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let storage: StorageService;
  let buyer: Agent;
  let alerts: MockInstance<AlertService['send']>;

  const consent = (a: Agent) => a.post('/api/me/consents').set('Origin', ORIGIN).send({ type: 'photos', granted: true }).expect(200);
  const post = async (a: Agent, data?: Buffer) => a.post('/api/me/photos').set('Origin', ORIGIN).attach('file', data ?? (await noisy()), { filename: 'me.jpg', contentType: 'image/jpeg' });
  const rowOf = (id: string) => prisma.profilePhoto.findUniqueOrThrow({ where: { id } });
  /** Загружает фото: адрес на сайте, ключ хранилища, файл на диске и сама картинка, как её видит покупатель */
  async function upload(a: Agent = buyer) {
    const res = await post(a);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { id, url } = res.body.photos.at(-1) as { id: string; url: string };
    const key = (await rowOf(id)).storageKey;
    return { id, url, key, path: storage.localPath(key), plain: await shown(a, url) };
  }
  const shown = async (a: Agent, url: string) => (await a.get(url).buffer(true).expect(200)).body as Buffer;
  /** Положить фото открытым, как его сохраняла прежняя версия */
  const asBefore = (p: { path: string; plain: Buffer }) => writeFileSync(p.path, p.plain);
  const encrypt = () => app.get(PrivacyService).encryptPhotos(50);
  const remove = (id: string) => buyer.delete(`/api/me/photos/${id}`).set('Origin', ORIGIN);
  const files = () => (existsSync(storage.localPath('private/profiles')) ? readdirSync(storage.localPath('private/profiles'), { recursive: true }).map(String).filter((f) => /\.(webp|tmp)/.test(f)) : []);
  const unread = () => ((storage as unknown as { unreadableAt: number }).unreadableAt = 0);

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
    storage = app.get(StorageService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    config.photoKeys = [...own];
    unread();
    await resetDb(app);
    rmSync(storage.localPath('private/profiles'), { recursive: true, force: true });
    alerts = vi.spyOn(app.get(AlertService), 'send').mockResolvedValue();
    buyer = await makeUser(app, 'buyer@example.ru');
    await consent(buyer);
  });
  afterEach(() => {
    config.photoKeys = [...own];
    vi.restoreAllMocks();
  });

  it('файл с диска не открывается без ключа, а на сайте фото прежнее', async () => {
    const p = await upload();
    expect(formatOf(p.plain)).toBe('webp');
    expect(p.plain.length).toBeGreaterThan(5000);

    const file = readFileSync(p.path);
    expect(formatOf(file)).toBeNull();
    await expect(sharp(file).metadata()).rejects.toThrow();
    for (let at = 0; at + 16 <= p.plain.length; at += 16) expect(file.includes(p.plain.subarray(at, at + 16)), `байты с ${at}`).toBe(false);
    expect(file.includes('WEBP')).toBe(false);
    expect(() => decryptPhoto(p.key, file, [newKey(own[0]!.id)])).toThrow(PhotoUnreadable);
    expect(decryptPhoto(p.key, file, own).equals(p.plain)).toBe(true);
  });

  it('стилист видит фото по открытому вопросу', async () => {
    const stylist = await makeUser(app, 'stylist@example.ru', 'admin');
    const p = await upload();
    const { id: userId } = await prisma.user.findUniqueOrThrow({ where: { email: 'buyer@example.ru' } });
    const ask = await prisma.stylistRequest.create({ data: { userId, question: 'Какой цвет мне подойдёт?', sharePhotos: true } });
    const url = `/api/admin/stylist/${ask.id}/photos/${p.id}`;
    expect((await shown(stylist, url)).equals(p.plain)).toBe(true);

    config.photoKeys = [newKey('k9')];
    const res = await stylist.get(url);
    expect([res.status, res.body.message]).toEqual([404, 'Фото сейчас не открывается. Попробуйте позже или загрузите его заново.']);
  });

  it('фото отзыва публичное и лежит обычной картинкой', async () => {
    const res = await buyer.post('/api/me/reviews/photos').set('Origin', ORIGIN).attach('file', await jpeg(), { filename: 'r.jpg', contentType: 'image/jpeg' }).expect(201);
    expect(formatOf(readFileSync(storage.localPath(res.body.key)))).toBe('webp');
  });

  it('хранилище само закрывает всё, что кладут в папку фото покупателей', async () => {
    const key = `private/profiles/${randomUUID()}/${randomUUID()}.webp`;
    const plain = await sharp(await noisy()).webp().toBuffer();
    await storage.put(key, plain);
    const first = readFileSync(storage.localPath(key));
    await storage.put(key, plain);
    const second = readFileSync(storage.localPath(key));
    expect(first.subarray(20).equals(second.subarray(20))).toBe(false);

    const source = join(mkdtempSync(join(tmpdir(), 'photo-')), 'a.webp');
    writeFileSync(source, plain);
    await storage.putFile(key, source);
    expect(formatOf(readFileSync(storage.localPath(key)))).toBeNull();
    expect((await storage.read(key)).equals(plain)).toBe(true);

    // У файла ровно один адрес
    for (const other of ['private//profiles/a/b.webp', 'private/./profiles/a/b.webp', 'private/profiles/../profiles/a/b.webp', 'public/../private/profiles/a/b.webp']) {
      await expect(storage.put(other, plain), other).rejects.toThrow(/Недопустимый ключ/);
    }
  });

  it('файлы двух покупателей поменяли местами — чужое фото не откроется', async () => {
    const other = await makeUser(app, 'other@example.ru');
    await consent(other);
    const [a, b] = [await upload(), await upload(other)];
    const [fileA, fileB] = [readFileSync(a.path), readFileSync(b.path)];
    writeFileSync(a.path, fileB);
    writeFileSync(b.path, fileA);
    expect((await buyer.get(a.url)).status).toBe(404);
    expect((await other.get(b.url)).status).toBe(404);
    writeFileSync(a.path, fileA);
    expect((await shown(buyer, a.url)).equals(a.plain)).toBe(true);
  });

  it('испорченный файл не открывается, где бы его ни испортили', async () => {
    const p = await upload();
    const file = readFileSync(p.path);
    for (const at of [0, 4, 5, 6, 12, 40, file.length - 20, file.length - 1]) {
      const bad = Buffer.from(file);
      bad[at]! ^= 1;
      expect(() => decryptPhoto(p.key, bad, own), `байт ${at}`).toThrow(PhotoUnreadable);
    }
    for (const size of [0, 3, 5, 6, 9, 20, 24, 37, file.length - 1]) expect(() => decryptPhoto(p.key, file.subarray(0, size), own), `длина ${size}`).toThrow(PhotoUnreadable);
    writeFileSync(p.path, file.subarray(0, 30));
    expect((await buyer.get(p.url)).status).toBe(404);
  });

  it('неверный ключ: вместо фото — понятный ответ, одно сообщение администратору; права покупателя работают без ключа', async () => {
    const [a] = [await upload(), await upload()];
    config.photoKeys = [newKey(own[0]!.id)];
    for (let i = 0; i < 3; i++) {
      const res = await buyer.get(a.url);
      expect([res.status, res.body.message]).toEqual([404, 'Фото сейчас не открывается. Попробуйте позже или загрузите его заново.']);
    }
    expect(alerts).toHaveBeenCalledTimes(1);
    const [subject, text] = alerts.mock.calls[0]!;
    expect(subject).toBe('Не открывается фото покупателя: проверьте PHOTO_KEYS');
    expect(text).toContain(`ключ «${own[0]!.id}» в PHOTO_KEYS не тот`);
    expect(subject + text).not.toMatch(/[0-9a-f]{8}-/);

    // То же самое видно и без покупателей: при запуске и раз в сутки пробуем открыть одно фото
    unread();
    expect(await encrypt()).toEqual({ encrypted: 0, lost: 0, failed: [] });
    expect(alerts.mock.calls.map(([s]) => s)).toEqual([subject, subject]);

    config.photoKeys = [];
    expect((await buyer.get('/api/me/export').expect(200)).body.profile.photos).toHaveLength(2);
    await remove(a.id).expect(200);
    expect(existsSync(a.path)).toBe(false);
    await prisma.user.updateMany({ data: { lastActiveAt: new Date(Date.now() - 366 * 86_400_000) } });
    expect(await app.get(PrivacyService).expirePhotos()).toMatchObject({ photos: 1 });
    expect(files()).toEqual([]);
  });

  it('ключ не задан: новые фото не принимаются, загруженные раньше открываются, шифрование ждёт ключа', async () => {
    const p = await upload();
    asBefore(p);
    config.photoKeys = [];
    const res = await post(buyer);
    expect([res.status, res.body.message]).toEqual([503, 'Загрузка фото временно недоступна. Попробуйте позже.']);
    expect(await prisma.profilePhoto.count()).toBe(1);
    expect(files()).toHaveLength(1);
    expect(await encrypt()).toBeNull();
    expect((await shown(buyer, p.url)).equals(p.plain)).toBe(true);
    await buyer.get('/api/me/profile').expect(200);
    await buyer.post('/api/me/delete').set('Origin', ORIGIN).send({ password: PASSWORD }).expect(200);
    expect(files()).toEqual([]);
  });

  describe('фото, загруженные до шифрования', () => {
    it('открываются и один раз шифруются фоновой задачей', async () => {
      const list = [await upload(), await upload(), await upload()];
      for (const p of list.slice(0, 2)) asBefore(p);
      const kept = statSync(list[2]!.path).mtimeMs;
      expect((await shown(buyer, list[0]!.url)).equals(list[0]!.plain)).toBe(true);

      expect(await encrypt()).toEqual({ encrypted: 2, lost: 0, failed: [] });
      for (const p of list) {
        expect(formatOf(readFileSync(p.path))).toBeNull();
        expect((await shown(buyer, p.url)).equals(p.plain)).toBe(true);
      }
      expect(statSync(list[2]!.path).mtimeMs).toBe(kept);
      expect(await encrypt()).toEqual({ encrypted: 0, lost: 0, failed: [] });
      expect(files()).toHaveLength(3);
      expect(alerts).not.toHaveBeenCalled();

      // Вернули файлы из старой копии: следующий запуск суточной задачи закроет их снова
      asBefore(list[0]!);
      await app.get(JobsService).enqueue('privacy.photos', {});
      expect(formatOf(readFileSync(list[0]!.path))).toBeNull();
    });

    it('владелец удалил фото, пока оно шифровалось, — файл не возвращается', async () => {
      const [a, b] = [await upload(), await upload()];
      for (const p of [a, b]) asBefore(p);
      const original = storage.reencrypt.bind(storage);
      let deleting: Promise<unknown> | undefined;
      vi.spyOn(storage, 'reencrypt').mockImplementation((key, ready) =>
        original(key, async (replace) => {
          // Первое удаляют до замены, второе — в самый её момент: удаление дожидается её и убирает уже новый файл
          if (key === a.key) await remove(a.id).expect(200);
          await ready(async () => {
            if (key === b.key) {
              deleting = remove(b.id).expect(200).then((r) => r);
              await new Promise((r) => setTimeout(r, 300));
              expect(existsSync(b.path)).toBe(true);
            }
            await replace();
          });
        }),
      );
      expect(await encrypt()).toEqual({ encrypted: 1, lost: 0, failed: [] });
      await deleting;
      expect(await prisma.profilePhoto.count()).toBe(0);
      expect(files()).toEqual([]);
    });

    it('удаление аккаунта и отзыв согласия одновременно с шифрованием файлов не оставляют', async () => {
      for (let round = 0; round < 4; round++) {
        await consent(buyer);
        const list = [await upload(), await upload()];
        for (const p of list) asBefore(p);
        const act = round < 3 ? buyer.post('/api/me/consents').set('Origin', ORIGIN).send({ type: 'photos', granted: false }) : buyer.post('/api/me/delete').set('Origin', ORIGIN).send({ password: PASSWORD });
        const [res] = await Promise.all([act.then((r) => r), new Promise((r) => setTimeout(r, round * 4)).then(encrypt)]);
        expect(res.status).toBe(200);
        expect(files(), `круг ${round}`).toEqual([]);
      }
    });

    it('сервер остановился на полпути: фото цело, следующий запуск доделывает и убирает обрывок', async () => {
      const p = await upload();
      asBefore(p);
      await expect(storage.reencrypt(p.key, () => Promise.reject(new Error('остановка')))).rejects.toThrow('остановка');
      expect(readFileSync(p.path).equals(p.plain)).toBe(true);
      expect(files()).toHaveLength(1);

      // Убитый процесс прибрать за собой не успевает
      const [old, fresh] = [0, 1].map(() => `${p.path}.${randomUUID()}.tmp`) as [string, string];
      for (const f of [old, fresh]) writeFileSync(f, p.plain.subarray(0, 100));
      utimesSync(old, new Date(Date.now() - 2 * 3_600_000), new Date(Date.now() - 2 * 3_600_000));
      expect(await encrypt()).toMatchObject({ encrypted: 1, failed: [] });
      expect([existsSync(old), existsSync(fresh)]).toEqual([false, true]);
      expect((await shown(buyer, p.url)).equals(p.plain)).toBe(true);
    });

    it('новый файл записался с ошибкой — прежний остаётся, администратор узнаёт', async () => {
      const [a, b] = [await upload(), await upload()];
      for (const p of [a, b]) asBefore(p);
      vi.mocked(writeFile).mockImplementationOnce(async (file, data) => writeFileSync(String(file), (data as Buffer).subarray(0, -1)));
      const r = (await encrypt())!;
      expect([r.encrypted, r.failed.length]).toEqual([1, 1]);
      const broken = [a, b].find((p) => p.key.endsWith(r.failed[0]!.photo))!;
      expect(readFileSync(broken.path).equals(broken.plain)).toBe(true);
      expect(files()).toHaveLength(2);
      expect(alerts.mock.calls[0]![0]).toBe('Не удалось зашифровать фото покупателей: 1');

      // Место на диске кончилось: в сообщении — код ошибки, а не путь с покупателем
      vi.mocked(writeFile).mockRejectedValueOnce(Object.assign(new Error(`ENOSPC: no space left on device, open '${broken.path}'`), { code: 'ENOSPC', syscall: 'write' }));
      expect((await encrypt())!.failed[0]!.reason).toBe('ENOSPC');
      expect(alerts.mock.calls.flat().join(' ')).not.toMatch(/[0-9a-f]{8}-/);
      expect(await encrypt()).toMatchObject({ encrypted: 1, failed: [] });
    });

    it('файл, о котором база уже не знает, тоже не остаётся открытым', async () => {
      const p = await upload();
      asBefore(p);
      await prisma.profilePhoto.deleteMany();
      expect(await encrypt()).toEqual({ encrypted: 1, lost: 1, failed: [] });
      expect(decryptPhoto(p.key, readFileSync(p.path), own).equals(p.plain)).toBe(true);
    });

    it('шифруются сами после запуска новой версии', async () => {
      const p = await upload();
      asBefore(p);
      const queue = new Queue('aesculap', { connection: { url: config.redisUrl } });
      await queue.obliterate({ force: true });
      process.env.JOBS_INLINE = '0';
      const next = await bootApp().finally(() => (process.env.JOBS_INLINE = '1'));
      try {
        await vi.waitFor(() => expect(formatOf(readFileSync(p.path))).toBeNull(), { timeout: 10_000 });
      } finally {
        await next.close();
        await queue.obliterate({ force: true });
        await queue.close();
      }
      expect((await shown(buyer, p.url)).equals(p.plain)).toBe(true);
    });
  });

  it('смена ключа: прежние фото открываются и переходят на новый, после этого прежний ключ не нужен', async () => {
    const old = await upload();
    const [next, before] = [newKey('k2'), own[0]!];
    config.photoKeys = [next, before];
    const fresh = await upload();
    expect([keyIdOf(readFileSync(old.path)), keyIdOf(readFileSync(fresh.path))]).toEqual([before.id, 'k2']);
    expect((await shown(buyer, old.url)).equals(old.plain)).toBe(true);

    // Прежний ключ убрали раньше времени: фото не теряется, администратор узнаёт, какого ключа не хватает
    config.photoKeys = [next];
    const file = readFileSync(old.path);
    expect((await encrypt())!.failed).toEqual([{ photo: `${old.id}.webp`, reason: `в PHOTO_KEYS нет ключа «${before.id}»` }]);
    expect(alerts.mock.calls.find(([s]) => s === 'Не удалось зашифровать фото покупателей: 1')![1]).toContain(`нет ключа «${before.id}»`);
    expect(readFileSync(old.path).equals(file)).toBe(true);

    config.photoKeys = [next, before];
    expect(await encrypt()).toEqual({ encrypted: 1, lost: 0, failed: [] });
    config.photoKeys = [next];
    for (const p of [old, fresh]) expect((await shown(buyer, p.url)).equals(p.plain)).toBe(true);
  });

  it('фото по запросу покупателя: открытая картинка и запись в журнале', async () => {
    const p = await upload();
    expect((await photoFile(prisma, storage, ' Buyer@example.ru', 1)).equals(p.plain)).toBe(true);
    expect(await prisma.auditLog.findFirst({ where: { action: 'user.photo.export' } })).toMatchObject({ actorId: null, entity: 'user', data: { photoId: p.id, via: 'scripts/photo-file.ts' } });
    await expect(photoFile(prisma, storage, 'buyer@example.ru', 2)).rejects.toThrow('Фото № 2');
    await expect(photoFile(prisma, storage, 'nobody@example.ru', 1)).rejects.toThrow('не найден');
  });

  it('в архиве файлов фото зашифрованы; открытое фото проверка восстановления находит', async () => {
    const [p] = [await upload(), await upload()];
    const dir = mkdtempSync(join(tmpdir(), 'backup-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // Базу здесь не проверяем: вместо клиентов PostgreSQL — заглушки
    for (const name of ['psql', 'pg_dump', 'pg_restore']) {
      writeFileSync(join(bin, name), '#!/bin/sh\necho 0\n');
      chmodSync(join(bin, name), 0o755);
    }
    const env = { PATH: `${bin}:${process.env.PATH}`, DATABASE_URL: 'postgresql://x/x', ADMIN_URL: 'postgresql://x/y', BACKUP_DIR: join(dir, 'copies'), STORAGE_DIR: storage.root };
    const sh = (name: string) => {
      try {
        return execFileSync('bash', [join(REPO, 'ops', name)], { env, encoding: 'utf8', stdio: 'pipe' });
      } catch (e) {
        return `код ${(e as { status: number }).status}\n${(e as { stdout: string }).stdout}`;
      }
    };
    const check = () => {
      rmSync(env.BACKUP_DIR, { recursive: true, force: true });
      sh('backup.sh');
      return sh('restore-check.sh');
    };
    try {
      expect(check()).toMatch(/✓ фото покупателей в архиве: 2, открытых нет\nВосстановление проверено/);
      asBefore(p);
      const out = check();
      expect(out).toMatch(/^код 1\n/);
      expect(out).toMatch(/✗ открытых фото покупателей в .*: 1 из 2/);
      await encrypt();
      expect(check()).toMatch(/: 2, открытых нет/);

      const archive = join(env.BACKUP_DIR, readdirSync(env.BACKUP_DIR).find((f) => f.startsWith('files-'))!);
      writeFileSync(archive, readFileSync(archive).subarray(0, 200));
      expect(sh('restore-check.sh')).toMatch(/^код 1\n[^]*✗ архив файлов не читается/);
      rmSync(archive);
      expect(sh('restore-check.sh')).toMatch(/! архива файлов в .* нет\nВосстановление проверено/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('PHOTO_KEYS', () => {
  const secret = () => randomBytes(32).toString('base64');

  it('первый ключ — для новых фото; ошибки называют переменную, но не значение', () => {
    const [a, b] = [secret(), secret()];
    expect(parsePhotoKeys(`k2:${a},k1:${b}`)).toEqual([{ id: 'k2', secret: Buffer.from(a, 'base64') }, { id: 'k1', secret: Buffer.from(b, 'base64') }]);
    const bad = [a, `:${a}`, `K1:${a}`, `k 1:${a}`, `${'k'.repeat(17)}:${a}`, `k1:${a.slice(4)}`, `k1:${a}${b}`, 'k1:', `k1:${randomBytes(32).toString('hex')}`, `k1:${a},`, `k1:${a}, k2:${b}`, `k1:${a},k1:${b}`, `k1:${a},k2:${a}`];
    for (const value of bad) {
      const e = (() => {
        try {
          return parsePhotoKeys(value), null;
        } catch (err) {
          return err as Error;
        }
      })();
      expect(e?.message, value).toMatch(/^PHOTO_KEYS: /);
      for (const part of [a, b]) expect(e!.message).not.toContain(part.slice(0, 10));
    }
  });

  it('ключ разработки в продакшене не действует: сайт не стартует, демо-стенд стартует без загрузки фото', () => {
    expect(photoKeysFrom({ NODE_ENV: 'development' })).toHaveLength(1);
    expect(photoKeysFrom({ NODE_ENV: 'production', PHOTO_KEYS: ' ' })).toEqual([]);
    expect(photoKeysFrom({ NODE_ENV: 'production', PHOTO_KEYS: `k1:${secret()}\n` }).map((k) => k.id)).toEqual(['k1']);

    const before = { ...config };
    vi.stubEnv('ALLOW_TEST_PROVIDERS', '');
    try {
      Object.assign(config, { isProd: true, photoKeys: [] });
      expect(assertProductionConfig).toThrow(/\n- нужен PHOTO_KEYS/);
      config.photoKeys = [newKey('k1')];
      expect(assertProductionConfig).not.toThrow(/PHOTO_KEYS/);
      config.photoKeys = [];
      vi.stubEnv('ALLOW_TEST_PROVIDERS', '1');
      expect(assertProductionConfig).not.toThrow();
    } finally {
      Object.assign(config, before);
      vi.unstubAllEnvs();
    }
  });

  it('имя ключа видно по началу файла, обычное фото за зашифрованное не принимается', async () => {
    const key = newKey('k'.repeat(16));
    const photo = await jpeg();
    const file = encryptPhoto('a', photo, key);
    expect(keyIdOf(file.subarray(0, PHOTO_HEAD))).toBe(key.id);
    expect(keyIdOf(photo)).toBeNull();
    expect(decryptPhoto('a', file, [newKey('k1'), key]).equals(photo)).toBe(true);
  });

  it('проверка боевых настроек: ключ обязателен, на демо-стенде — предупреждение', () => {
    const dir = mkdtempSync(join(tmpdir(), 'check-env-'));
    const check = (value: string, ...args: string[]) => {
      const file = join(dir, 'env');
      writeFileSync(file, `PHOTO_KEYS=${value}\n`, { mode: 0o600 });
      let out = '';
      try {
        out = execFileSync('bash', [join(REPO, 'ops/check-env.sh'), file, ...args], { encoding: 'utf8', stdio: 'pipe' });
      } catch (e) {
        out = (e as { stdout: string }).stdout;
      }
      for (const part of value.split(/[:,]/).filter((v) => v.length > 20)) expect(out).not.toContain(part);
      return out.split('\n').filter((l) => /^[✗!] PHOTO_KEYS/.test(l)).map((l) => l[0]);
    };
    const [a, b] = [secret(), secret()];
    try {
      expect(check(`k1:${a}`)).toEqual([]);
      expect(check(`k2:${b},k1:${a}`)).toEqual([]);
      expect(check('')).toEqual(['✗']);
      expect(check('', '--demo')).toEqual(['!']);
      for (const v of [a, `K1:${a}`, `k1:${a.slice(4)}`, `k1:${a},`, `k1:${a}, k2:${b}`, `k1:${a},k1:${b}`, `k1:${a},k2:${a}`]) {
        expect(check(v), v).toEqual(['✗']);
        expect(check(v, '--demo'), v).toEqual(['✗']);
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
