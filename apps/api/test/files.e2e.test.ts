import type { INestApplication } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { connect, type AddressInfo, type Socket } from 'node:net';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/common/prisma.service';
import { StorageService } from '../src/common/storage.service';
import { ORIGIN, PASSWORD, agent, bootApp, makeUser, resetDb } from './helpers';

/**
 * Процесс API один на весь сайт: необработанная ошибка потока или обрыв соединения не должны его завершать.
 * Если ошибка останется необработанной, vitest завершит прогон с «Unhandled Errors», даже когда сами проверки прошли.
 */
describe('отдача и приём файлов не останавливают API', () => {
  let app: INestApplication;
  let storage: StorageService;
  let port: number;
  const dir = `t${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    app = await bootApp();
    storage = app.get(StorageService);
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
  });
  beforeEach(() => resetDb(app));
  afterAll(async () => {
    await rm(storage.localPath(`public/${dir}`), { recursive: true, force: true });
    await app.close();
  });

  const alive = async () => expect((await agent(app).get('/api/healthz')).status).toBe(200);
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const raw = (head: string): Promise<Socket> =>
    new Promise((resolve, reject) => {
      const s = connect(port, '127.0.0.1', () => {
        s.write(head);
        resolve(s);
      });
      s.on('error', reject);
    });

  it('адрес папки — 404, сервер работает', async () => {
    await storage.put(`public/${dir}/sub/a.webp`, Buffer.from('x'));
    // Папка с именем как у файла и как у копии по ширине
    await mkdir(storage.localPath(`public/${dir}/dir.webp`), { recursive: true });
    await mkdir(storage.localPath(`public/${dir}/dir_w320.v1.webp`), { recursive: true });
    for (const path of [dir, `${dir}/`, `${dir}/sub`, `${dir}/dir.webp`, `${dir}/dir_w320.v1.webp`, `${dir}/dir_w640.v1.webp`, '.', `${dir}/нет.webp`, `${dir}/../../private`]) {
      const res = await agent(app).get(`/api/files/${encodeURI(path)}`);
      expect(res.status, path).toBe(404);
      // Ответ об ошибке не должен попасть в вечный кэш браузера
      expect(res.headers['cache-control'] ?? '', path).not.toContain('immutable');
    }
    await alive();
  });

  it('файл отдаётся целиком, частями и по HEAD', async () => {
    const data = randomBytes(5000);
    await storage.put(`public/${dir}/v.mp4`, data);
    const url = `/api/files/${dir}/v.mp4`;
    const full = await agent(app).get(url).buffer(true).parse(binary);
    expect(full.status).toBe(200);
    expect(full.headers).toMatchObject({ 'content-type': 'video/mp4', 'content-length': '5000', 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
    expect(data.equals(full.body as Buffer)).toBe(true);

    const part = await agent(app).get(url).set('Range', 'bytes=0-1').buffer(true).parse(binary);
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 0-1/5000');
    expect(data.subarray(0, 2).equals(part.body as Buffer)).toBe(true);

    const outside = await agent(app).get(url).set('Range', 'bytes=9000-');
    expect(outside.status).toBe(416);
    expect(outside.headers['content-range']).toBe('bytes */5000');

    const head = await agent(app).head(url);
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe('5000');
    expect((await agent(app).get(url).set('If-None-Match', full.headers.etag!)).status).toBe(304);
  });

  it('файл исчез между проверкой и чтением — 404', async () => {
    const original = storage.exists.bind(storage);
    storage.exists = async () => true;
    try {
      expect((await agent(app).get(`/api/files/${dir}/gone.webp`)).status).toBe(404);
      expect((await agent(app).get(`/api/files/${dir}/sub`)).status).toBe(404);
    } finally {
      storage.exists = original;
    }
    await alive();
  });

  it('посетитель оборвал скачивание — сервер работает', async () => {
    await storage.put(`public/${dir}/big.mp4`, randomBytes(12 * 1048576));
    for (let i = 0; i < 5; i++) {
      const s = await raw(`GET /api/files/${dir}/big.mp4 HTTP/1.1\r\nHost: x\r\n\r\n`);
      await new Promise((r) => s.once('data', r));
      s.destroy();
    }
    await pause(200);
    await alive();
  });

  it('посетитель оборвал загрузку фото — сервер работает, файл не сохранён', async () => {
    await makeUser(app, 'buyer@example.ru');
    const login = await agent(app).post('/api/auth/login').set('Origin', ORIGIN).send({ email: 'buyer@example.ru', password: PASSWORD });
    const cookie = (login.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    const start = '--b\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n';
    for (const body of ['', '--b\r\nContent-Dispo', start, start + 'x'.repeat(70_000)]) {
      const s = await raw(`POST /api/me/photos HTTP/1.1\r\nHost: x\r\nOrigin: ${ORIGIN}\r\nCookie: ${cookie}\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: 900000\r\n\r\n${body}`);
      await pause(60);
      s.destroy();
    }
    await pause(200);
    await alive();
    expect(await app.get(PrismaService).profilePhoto.count()).toBe(0);
  });

  it('фото из анкеты удалено с диска — 404 без пути к файлу', async () => {
    const buyer = await makeUser(app, 'buyer@example.ru');
    await buyer.post('/api/me/consents').set('Origin', ORIGIN).send({ type: 'photos', granted: true });
    const jpg = await sharp({ create: { width: 600, height: 600, channels: 3, background: '#888' } }).jpeg().toBuffer();
    const up = await buyer.post('/api/me/photos').set('Origin', ORIGIN).attach('file', jpg, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const photo = await app.get(PrismaService).profilePhoto.findFirstOrThrow();
    const ok = await buyer.get(`/api/me/photos/${photo.id}`);
    expect(ok.status).toBe(200);
    expect(ok.headers).toMatchObject({ 'content-type': 'image/webp', 'cache-control': 'private, no-store' });

    await rm(storage.localPath(photo.storageKey));
    const res = await buyer.get(`/api/me/photos/${photo.id}`);
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('storage');
    await alive();
  });
});

/** Тело ответа как есть: supertest не собирает двоичные ответы сам */
function binary(res: NodeJS.ReadableStream, done: (e: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
  res.on('end', () => done(null, Buffer.concat(chunks)));
}
