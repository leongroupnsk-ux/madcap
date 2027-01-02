import 'reflect-metadata';
import { BadRequestException, Controller, Get, Logger, NotFoundException, Param, ParseUUIDPipe, Post, ServiceUnavailableException, UseInterceptors, type INestApplication } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { connect, type AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { setupApp } from '../src/bootstrap';
import { RedisService } from '../src/common/redis.service';
import { config } from '../src/config';
import { ErrorAlertsService, routeOf, scrub } from '../src/monitoring/error-alerts.service';
import { TelegramService } from '../src/notifications/telegram.service';
import { ORIGIN } from './helpers';

@Controller('test-boom')
class BoomController {
  @Get()
  boom() {
    throw new TypeError('сломалось у ivan.petrov@example.ru, телефон +7 (912) 345-67-89, заказ 12345678');
  }

  @Get('cdek')
  cdek() {
    throw new ServiceUnavailableException({ message: 'СДЭК недоступен' });
  }

  @Post('upload')
  @UseInterceptors(FileInterceptor('file'))
  upload() {
    throw new TypeError('не удалось сохранить файл');
  }

  @Get('bad')
  bad() {
    throw new BadRequestException({ message: 'Проверьте поля формы', errors: { name: 'Укажите имя' } });
  }

  @Get('missing')
  missing() {
    throw new NotFoundException();
  }

  @Get('cards/:id')
  card(@Param('id', ParseUUIDPipe) id: string) {
    return { id };
  }
}

describe('сообщения об ошибках в Telegram', () => {
  let app: INestApplication;
  let tg: TelegramService;
  let alerts: ErrorAlertsService;
  const chat = config.alertTelegramChatId;

  /** Сообщение уходит без ожидания ответа API — ждём его появления */
  const waitSent = async (n: number) => {
    for (let i = 0; i < 50 && tg.sent.length < n; i++) await new Promise((r) => setTimeout(r, 20));
    return tg.sent;
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule], controllers: [BoomController] }).compile();
    app = mod.createNestApplication({ logger: false });
    setupApp(app);
    await app.init();
    tg = app.get(TelegramService);
    alerts = app.get(ErrorAlertsService);
    config.alertTelegramChatId = '-100500';
  });
  afterAll(async () => {
    config.alertTelegramChatId = chat;
    await app.close();
  });
  beforeEach(async () => {
    const redis = app.get(RedisService).client;
    const keys = [...(await redis.keys('erra:*')), ...(await redis.keys('rl:client-error:*'))];
    if (keys.length) await redis.del(...keys);
    tg.sent.length = 0;
  });

  it('сбой API: русский текст вместо стандартного, одно сообщение без персональных данных, повторы — сводкой', async () => {
    const res = await request(app.getHttpServer()).get('/api/test-boom?email=ivan.petrov@example.ru');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ statusCode: 500, message: 'Сервер временно не отвечает. Попробуйте ещё раз.' });
    const [m] = await waitSent(1);
    expect(m.chatId).toBe('-100500');
    expect(m.text).toContain('API');
    expect(m.text).toContain('GET /api/test-boom');
    expect(m.text).toContain('TypeError: сломалось у <почта>, телефон <телефон>, заказ <число>');
    expect(m.text).not.toMatch(/ivan|912|12345678|email=/);

    for (let i = 0; i < 3; i++) await request(app.getHttpServer()).get('/api/test-boom');
    await new Promise((r) => setTimeout(r, 100));
    expect(tg.sent).toHaveLength(1);
    await alerts.digest();
    expect(tg.sent).toHaveLength(2);
    expect(tg.sent[1].text).toContain('ещё 3 ошибок за 10 минут');
    expect(tg.sent[1].text).toContain('3× API: GET /api/test-boom');
    // Сводка отправлена — следующая пустая и не приходит
    await alerts.digest();
    expect(tg.sent).toHaveLength(2);
  });

  it('5xx от внешнего сервиса — сообщение; ошибка клиента (4xx) — нет', async () => {
    expect((await request(app.getHttpServer()).get('/api/test-boom/bad')).status).toBe(400);
    expect((await request(app.getHttpServer()).get('/api/test-boom/cdek')).status).toBe(503);
    const sent = await waitSent(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('ServiceUnavailableException: СДЭК недоступен');
  });

  it('экран показывает ответ как есть: стандартные английские тексты заменены, свои — прежние', async () => {
    const ask = async (path: string) => {
      const { status, body } = await request(app.getHttpServer()).get(`/api/${path}`);
      return { status, body };
    };
    expect(await ask('test-boom/missing')).toEqual({ status: 404, body: { statusCode: 404, message: 'Не найдено' } });
    expect(await ask('нет-такого-адреса')).toEqual({ status: 404, body: { statusCode: 404, message: 'Не найдено' } });
    expect(await ask('test-boom/cards/abc')).toEqual({ status: 400, body: { statusCode: 400, message: 'Некорректный адрес или запрос' } });
    expect(await ask('test-boom/cdek')).toEqual({ status: 503, body: { message: 'СДЭК недоступен' } });
    expect(await ask('test-boom/bad')).toEqual({ status: 400, body: { message: 'Проверьте поля формы', errors: { name: 'Укажите имя' } } });
    const broken = await request(app.getHttpServer()).post('/api/auth/login').set('Origin', ORIGIN).set('Content-Type', 'application/json').send('{"email":');
    expect([broken.status, broken.body.message]).toEqual([400, 'Некорректный адрес или запрос']);
  });

  it('неверное тело и оборванный покупателем запрос — не сбой', async () => {
    const post = (type: string, body: string) => request(app.getHttpServer()).post('/api/auth/login').set('Origin', ORIGIN).set('Content-Type', type).send(body);
    expect((await post(`application/json; charset=${'A'.repeat(12_000)}`, '{}')).status).toBe(415);
    expect((await post('application/json', '{"email":')).status).toBe(400);
    expect((await post('application/json', JSON.stringify({ email: 'x'.repeat(200_000) }))).status).toBe(413);

    await app.listen(0);
    const { port } = app.getHttpServer().address() as AddressInfo;
    const cut = [
      ['/api/client-errors', 'application/json', '{"message":"'],
      ['/api/test-boom/upload', 'multipart/form-data; boundary=b', '--b\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\nначало'],
    ];
    for (const [path, type, start] of cut) {
      const s = connect(port, '127.0.0.1');
      await new Promise<void>((r) => s.once('connect', () => r()));
      s.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nOrigin: ${ORIGIN}\r\nContent-Type: ${type}\r\nContent-Length: 5000\r\n\r\n${start}`);
      await new Promise((r) => setTimeout(r, 50));
      s.destroy();
    }
    await new Promise((r) => setTimeout(r, 200));
    expect(tg.sent).toHaveLength(0);
    // Файл принят целиком, а сохранить его не вышло — это сбой, и сообщение приходит
    expect((await request(app.getHttpServer()).post('/api/test-boom/upload').set('Origin', ORIGIN).attach('file', Buffer.from('x'), 'a.jpg')).status).toBe(500);
    expect((await waitSent(1))[0].text).toContain('не удалось сохранить файл');
  });

  it('не больше 20 отдельных сообщений в час, остальное — в сводке', async () => {
    for (let i = 0; i < 25; i++) await alerts.report({ source: 'api', where: `GET /api/x${'a'.repeat(i % 26)}`, message: `Ошибка вида ${String.fromCharCode(1072 + i)}` });
    expect(tg.sent).toHaveLength(20);
    expect(tg.sent[19].text).toContain('20-е сообщение за час');
    await alerts.digest();
    expect(tg.sent[20].text).toContain('ещё 5 ошибок');
  });

  it('ошибка рендера сайта: принимается только изнутри, не через Caddy', async () => {
    const body = { route: '/product/[slug]', method: 'GET', kind: 'render', message: 'TypeError: x is undefined' };
    expect((await request(app.getHttpServer()).post('/api/internal/errors').set('X-Forwarded-For', '203.0.113.7').send(body)).status).toBe(404);
    expect(tg.sent).toHaveLength(0);
    expect((await request(app.getHttpServer()).post('/api/internal/errors').send(body)).status).toBe(204);
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain('Сайт (сервер)');
    expect(tg.sent[0].text).toContain('GET /product/[slug] (render)');
  });

  it('экран ошибки в браузере: без ссылок, слаг товара схлопнут, не больше 10 за 10 минут с адреса', async () => {
    const send = (message: string) =>
      request(app.getHttpServer()).post('/api/client-errors').set('Origin', ORIGIN).send({ path: '/product/kostyum-klassika-42?utm=1', message, stack: 'at x (app.js:1:1)' });
    expect((await send('Ошибка: перейдите на https://phish.example/login')).status).toBe(204);
    expect(tg.sent).toHaveLength(1);
    expect(tg.sent[0].text).toContain('Сайт (браузер покупателя)');
    expect(tg.sent[0].text).toContain('/product/:slug');
    expect(tg.sent[0].text).toContain('<ссылка>');
    expect(tg.sent[0].text).not.toContain('phish');
    for (let i = 0; i < 9; i++) expect((await send('та же ошибка')).status).toBe(204);
    expect((await send('та же ошибка')).status).toBe(429);
    expect((await request(app.getHttpServer()).post('/api/client-errors').set('Origin', ORIGIN).send({ path: '/', message: 'x'.repeat(3000) })).status).toBe(400);
  });

  it('сбой на странице из письма: кода нет ни в сообщении, ни в логе, а место сбоя в логе видно', async () => {
    const token = 'Zb3-k_9xQw7';
    const log = vi.spyOn(Logger.prototype, 'warn');
    try {
      const body = { path: `/reset-password?token=${token}`, message: `Не открылось /reset-password?token=${token}&x=1`, stack: `at f (https://shop.test/reset-password?token=${token}:12:5)\nat g (https://shop.test/_next/app.js:1:42)` };
      expect((await request(app.getHttpServer()).post('/api/client-errors').set('Origin', ORIGIN).send(body)).status).toBe(204);
      const lines = log.mock.calls.map(([m]) => String(m));
      expect(lines.join()).toContain('/reset-password: at f (https://shop.test/reset-password:12:5)\nat g (https://shop.test/_next/app.js:1:42)');
      expect(tg.sent[0].text).toContain('Не открылось /reset-password');
      expect([...lines, tg.sent[0].text].filter((t) => t.includes(token))).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it('очистка текста и путей', () => {
    expect(scrub('Пользователь 3f2b1c4d-1111-4222-8333-444455556666 / 8 912 345 67 89 / токен abcdefghijklmnopqrstuvwxyz0123456789ABCD')).toBe('Пользователь :id / <телефон> / токен <токен>');
    expect(routeOf('/account/orders/MK-2611-0042?tab=1#x')).toBe('/account/orders/:slug');
    expect(routeOf('/catalog/kostyumy')).toBe('/catalog/kostyumy');
    expect(routeOf('/reset-password')).toBe('/reset-password');
    expect(routeOf('/api/internal/x/42')).toBe('/api/internal/x/:slug');
  });
});
