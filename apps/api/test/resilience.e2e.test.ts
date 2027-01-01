import { randomUUID } from 'node:crypto';
import { dateRu, fromMskInput, mskInput, mskMonthStart, mskParts, timeRu } from '@aesculap/shared';
import type { INestApplication } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Test } from '@nestjs/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalRefused, ExternalUnavailable, eachUntilOutage } from '../src/common/external';
import { JobsService, type JobRun } from '../src/common/jobs.service';
import { MailRejected, mailError } from '../src/common/mail.service';
import { PrismaService } from '../src/common/prisma.service';
import { RateLimitService } from '../src/common/rate-limit.service';
import { RedisService } from '../src/common/redis.service';
import { config } from '../src/config';
import { CdekProvider } from '../src/delivery/cdek.provider';
import { ImportService } from '../src/import/import.service';
import { ErrorAlertsService } from '../src/monitoring/error-alerts.service';
import { YooKassaProvider } from '../src/payments/yookassa.provider';
import { catalogChanged } from '../src/storefront/catalog-cache';
import { ORIGIN, bootApp, fileServer, jpeg, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

const HOUR = 3_600_000;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const html = (status: number) => new Response('<html>502 Bad Gateway</html>', { status });

/** Redis, которого нет: порт закрыт */
function deadRedis() {
  const url = config.redisUrl;
  config.redisUrl = 'redis://127.0.0.1:1';
  try {
    return new RedisService();
  } finally {
    config.redisUrl = url;
  }
}

describe('устойчивость: провайдеры, очередь, Redis, импорт, даты', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('ответы провайдеров', () => {
    const refund = { paymentId: 'p-1', amount: 12345, description: 'Возврат', idempotenceKey: 'cancel:1', receipt: { customer: { email: 'a@b.ru', phone: '' }, items: [] }, sources: [] } as never;

    it('ЮKassa: таймаут, 5xx, 429 и мусор — «неизвестно», 4xx — отказ с причиной', async () => {
      const yk = new YooKassaProvider();
      const f = vi.spyOn(globalThis, 'fetch');
      for (const bad of [() => Promise.reject(new TypeError('fetch failed')), async () => html(502), async () => json(500, { description: 'сбой' }), async () => json(429, {})]) {
        f.mockImplementationOnce(bad);
        await expect(yk.createRefund(refund)).rejects.toBeInstanceOf(ExternalUnavailable);
      }
      f.mockResolvedValueOnce(json(400, { description: 'Refund amount is too large' }));
      await expect(yk.createRefund(refund)).rejects.toMatchObject({ httpStatus: 400, detail: expect.stringContaining('Refund amount is too large') });

      f.mockClear();
      f.mockResolvedValueOnce(json(200, { id: 'rf-1', status: 'canceled', cancellation_details: { reason: 'insufficient_funds' } }));
      expect(await yk.createRefund(refund)).toEqual({ id: 'rf-1', status: 'canceled', cancelReason: 'insufficient_funds' });
      const [, init] = f.mock.calls[0] as [string, RequestInit];
      expect((init.headers as Record<string, string>)['Idempotence-Key']).toBe('cancel:1');
      expect(JSON.parse(init.body as string)).toMatchObject({ amount: { value: '123.45' }, metadata: { refundKey: 'cancel:1' } });
    });

    it('ЮKassa: список возвратов читается до последней страницы', async () => {
      const item = (id: string) => ({ id, status: 'succeeded', amount: { value: '10.00' }, created_at: '2026-12-30T10:00:00Z', metadata: { refundKey: `k-${id}` } });
      const f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(200, { items: [item('1')], next_cursor: 'дальше' })).mockResolvedValueOnce(json(200, { items: [item('2')] }));
      const list = await new YooKassaProvider().listRefunds('p-1');
      expect(list.map((r) => [r.id, r.key, r.amount])).toEqual([['1', 'k-1', 1000], ['2', 'k-2', 1000]]);
      expect(String(f.mock.calls[1][0])).toContain('cursor=');
    });

    it('СДЭК: сбой отличается от отказа, заказ ищется по нашему номеру', async () => {
      const cdek = new CdekProvider();
      const f = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(200, { access_token: 't', expires_in: 3600 }));
      f.mockResolvedValueOnce(json(200, { entity: { uuid: 'u-1' }, requests: [{ type: 'CREATE', state: 'SUCCESSFUL' }] }));
      expect(await cdek.findOrder('123-1')).toBe('u-1');
      expect(String(f.mock.calls[1][0])).toMatch(/\/orders\?im_number=123-1$/);
      f.mockResolvedValueOnce(json(400, { requests: [{ type: 'GET', state: 'INVALID', errors: [{ message: 'Entity is not found' }] }] }));
      expect(await cdek.findOrder('123-1')).toBeNull();
      f.mockResolvedValueOnce(json(200, { entity: { uuid: 'u-2' }, requests: [{ type: 'CREATE', state: 'INVALID' }] }));
      expect(await cdek.findOrder('123-1')).toBeNull();
      // Сбой и отказ по ключам — не «такого заказа нет»
      f.mockResolvedValueOnce(html(502));
      await expect(cdek.findOrder('123-1')).rejects.toBeInstanceOf(ExternalUnavailable);
      f.mockResolvedValueOnce(json(403, {}));
      await expect(cdek.findOrder('123-1')).rejects.toBeInstanceOf(ExternalRefused);
      f.mockResolvedValueOnce(json(200, { requests: [{ type: 'CREATE', state: 'INVALID', errors: [{ message: 'нет такого ПВЗ' }] }] }));
      expect(await cdek.checkOrder('u-1')).toEqual({ state: 'invalid', reason: 'нет такого ПВЗ' });
      // Приёмка — первый статус в пути, а не создание накладной и не последний; время СДЭК пишет без двоеточия в поясе
      const status = (code: string, date_time: string) => ({ code, name: code, date_time });
      f.mockResolvedValueOnce(json(200, { entity: { cdek_number: '77', statuses: [status('SENT_TO_TRANSIT_CITY', '2026-12-30T18:00:00+0000'), status('RECEIVED_AT_SHIPMENT_WAREHOUSE', '2026-12-30T12:45:00+0000'), status('CREATED', '2026-12-29T09:00:00+0000')] } }));
      expect(await cdek.getOrder('u-1')).toMatchObject({ trackNo: '77', status: 'in_transit', acceptedAt: new Date('2026-12-30T12:45:00Z') });
      f.mockResolvedValueOnce(json(200, { entity: { statuses: [status('CREATED', '2026-12-29T09:00:00+0000')] } }));
      expect(await cdek.getOrder('u-1')).toMatchObject({ status: null, acceptedAt: null });
    });

    it('обход списка прекращается после трёх недоступностей подряд, отдельные ошибки его не останавливают', async () => {
      const seen: number[] = [];
      const walk = (fail: (n: number) => Error | null) => {
        seen.length = 0;
        return eachUntilOutage([1, 2, 3, 4, 5, 6], async (n) => {
          seen.push(n);
          const e = fail(n);
          if (e) throw e;
        }, () => undefined);
      };
      expect(await walk((n) => (n > 1 ? new ExternalUnavailable('лежит') : null))).toBe(false);
      expect(seen).toEqual([1, 2, 3, 4]);
      expect(await walk(() => new Error('строка сломана'))).toBe(true);
      expect(await walk((n) => (n % 3 ? new ExternalUnavailable('лежит') : null))).toBe(true);
    });
  });

  it('отказ почты: нет такого ящика, не принято одно письмо или не работает вся почта', () => {
    const e = (code: string, command: string, responseCode?: number, response = '') => mailError(Object.assign(new Error('ошибка SMTP'), { code, command, responseCode, response }));
    expect(e('EENVELOPE', 'RCPT TO', 550, '550 5.1.1 User unknown')).toBeInstanceOf(MailRejected);
    for (const one of [e('EENVELOPE', 'RCPT TO', 452, '452 4.2.2 Mailbox full'), e('EENVELOPE', 'RCPT TO', 554, '554 5.7.1 Relay access denied'), e('EMESSAGE', 'DATA', 554, '554 5.7.1 Blocked as spam'), e('EMESSAGE', 'DATA', 554, '554 Message rejected')]) expect(one).toBeInstanceOf(ExternalRefused);
    for (const all of [
      e('EENVELOPE', 'MAIL FROM', 553, '553 Sender address rejected'), e('EENVELOPE', 'RCPT TO', 421, '421 Too many connections'),
      e('EAUTH', 'AUTH PLAIN', 535), e('ECONNECTION', 'CONN'), e('ETIMEDOUT', 'CONN'),
    ]) expect(all).toBeInstanceOf(ExternalUnavailable);
  });

  describe('очередь', () => {
    const names = ['aesculap', 'aesculap-orders', 'aesculap-mail', 'aesculap-telegram', 'aesculap-photos', 'aesculap-video'];
    const made: JobsService[] = [];
    const create = (redis: RedisService) => {
      process.env.JOBS_INLINE = '0';
      try {
        const jobs = new JobsService(redis);
        made.push(jobs);
        return jobs;
      } finally {
        process.env.JOBS_INLINE = '1';
      }
    };
    const wipe = async () => {
      for (const n of names) {
        const q = new Queue(n, { connection: { url: config.redisUrl } });
        await q.obliterate({ force: true });
        await q.close();
      }
    };
    beforeEach(wipe);
    afterEach(async () => {
      for (const j of made.splice(0)) await j.onModuleDestroy();
      await wipe();
    });

    it('постановка не ответила вовремя: обычную задачу потом пропускаем, а «одну на всех» выполняем — новой ей взамен не будет', async () => {
      const jobs = create(app.get(RedisService));
      const done: string[] = [];
      for (const n of ['t.plain', 't.photo', 't.last']) jobs.register(n, async () => void done.push(n));
      await jobs.onModuleInit();
      jobs.onApplicationBootstrap();
      const queue = (jobs as unknown as { queues: Map<string, Queue> }).queues.values().next().value!;
      const real = queue.add.bind(queue);
      // Команда дойдёт до Redis, когда её уже перестали ждать
      const late: Promise<unknown>[] = [];
      const slow = vi.spyOn(queue, 'add').mockImplementation((...a) => {
        const p = new Promise((r) => setTimeout(r, 3300)).then(() => real(...a));
        late.push(p);
        return p;
      });
      const res = await Promise.allSettled([jobs.enqueue('t.plain', {}), jobs.enqueue('t.photo', {}, { once: 'photo:1' })]);
      expect(res.map((r) => r.status)).toEqual(['rejected', 'rejected']);
      await Promise.all(late);
      slow.mockRestore();
      await real('t.last', {});
      await vi.waitFor(() => expect([...done].sort()).toEqual(['t.last', 't.photo']), { timeout: 5000 });
    }, 20_000);

    it('задача выполняется, повторяется после сбоя и знает о последней попытке; расписание переезжает в свою очередь', async () => {
      // Прошлая версия держала расписание в общей очереди
      const old = new Queue('aesculap', { connection: { url: config.redisUrl } });
      await old.upsertJobScheduler('t.sweep', { every: 60_000 }, { name: 't.sweep' });

      const jobs = create(app.get(RedisService));
      const runs: JobRun[] = [];
      const failed: string[] = [];
      let swept = 0;
      jobs.register('t.mail', async (_d, run) => {
        runs.push(run);
        if (runs.length < 2) throw new Error('почта лежит');
      }, { lane: 'mail' });
      jobs.register('t.broken', async () => {
        throw new Error('всегда');
      });
      jobs.register('t.sweep', async () => void swept++, { lane: 'orders' });
      jobs.onFinalFailure((name) => failed.push(name));
      await jobs.onModuleInit();
      await jobs.repeat('t.sweep', 60_000);
      jobs.onApplicationBootstrap();
      await jobs.enqueue('t.mail', {}, { attempts: 2, backoffMs: 50, drop: true });
      await jobs.enqueue('t.broken', {}, { attempts: 2, backoffMs: 10 });
      await vi.waitFor(() => expect([runs.length, failed.length, swept > 0]).toEqual([2, 1, true]), { timeout: 10_000 });
      expect(runs).toEqual([{ resumed: false, last: false }, { resumed: false, last: true }]);
      expect(failed).toEqual(['t.broken']);
      await vi.waitFor(async () => expect(await old.getJobSchedulersCount()).toBe(0));
      await old.close();
      // Письма могут содержать ссылки входа — после отправки записи не остаётся
      const mail = new Queue('aesculap-mail', { connection: { url: config.redisUrl } });
      await vi.waitFor(async () => expect(await mail.getJobCountByTypes('completed', 'failed', 'waiting', 'active', 'delayed')).toBe(0));
      await mail.close();
    });

    it('старые записи о выполненных задачах убираются при запуске', async () => {
      const q = new Queue('aesculap', { connection: { url: config.redisUrl } });
      const pipe = app.get(RedisService).client.pipeline();
      for (let i = 0; i < 2500; i++) pipe.zadd(q.toKey('completed'), i, `old-${i}`).hset(q.toKey(`old-${i}`), 'name', 'x', 'finishedOn', String(i));
      await pipe.exec();
      await create(app.get(RedisService)).onModuleInit();
      expect(await q.getCompletedCount()).toBeLessThanOrEqual(1000);
      await q.close();
    });

    it('прошлый запуск ещё идёт — следующий пропускается; зависший не держит вечно', async () => {
      const jobs = create(app.get(RedisService));
      let release!: () => void;
      const first = jobs.runRepeating('t', () => new Promise<void>((r) => (release = r)));
      const second = vi.fn(async () => undefined);
      await jobs.runRepeating('t', second);
      expect(second).not.toHaveBeenCalled();
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + 31 * 60_000);
      await jobs.runRepeating('t', second);
      expect(second).toHaveBeenCalledTimes(1);
      release();
      await first;
      await jobs.runRepeating('t', second);
      expect(second).toHaveBeenCalledTimes(2);
    });

    it('Redis принял задачу с опозданием, когда вызвавший уже обошёлся без неё, — она не выполняется', async () => {
      const jobs = create(app.get(RedisService));
      const run = vi.fn(async () => undefined);
      jobs.register('t', run, { lane: 'mail' });
      await jobs.onModuleInit();
      jobs.onApplicationBootstrap();
      const queue = (jobs as unknown as { queues: Map<string, Queue> }).queues.get('mail')!;
      const real = queue.add.bind(queue);
      let late!: Promise<unknown>;
      vi.spyOn(queue, 'add').mockImplementationOnce((...args) => (late = new Promise((r) => setTimeout(r, 3200)).then(() => real(...args))) as never);
      await expect(jobs.enqueue('t', { n: 1 }, { drop: true })).rejects.toThrow(/не ответил/);
      await late;
      await jobs.enqueue('t', { n: 2 }, { drop: true, patient: true });
      await vi.waitFor(() => expect(run).toHaveBeenCalled());
      expect(run.mock.calls.map(([d]: any) => d)).toEqual([{ n: 2 }]);
    });

    it('фоновая задача дожидается вернувшегося Redis, запрос покупателя — нет', async () => {
      const redis = app.get(RedisService);
      const jobs = create(redis);
      const run = vi.fn(async () => undefined);
      jobs.register('t', run);
      await jobs.onModuleInit();
      jobs.onApplicationBootstrap();
      const up = vi.spyOn(redis, 'up', 'get').mockReturnValue(false);
      await expect(jobs.enqueue('t', {})).rejects.toThrow(/Redis недоступен/);
      const waiting = jobs.enqueue('t', {}, { patient: true });
      setTimeout(() => up.mockRestore(), 500);
      await waiting;
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    });

    it('остановка сервера: идущая задача успевает поставить следующую, Redis закрывается последним', async () => {
      process.env.JOBS_INLINE = '0';
      const mod = await Test.createTestingModule({ providers: [RedisService, JobsService] }).compile().finally(() => (process.env.JOBS_INLINE = '1'));
      const jobs = mod.get(JobsService);
      let started!: () => void;
      const running = new Promise<void>((r) => (started = r));
      let queued = false;
      jobs.register('t.photo', async () => undefined, { lane: 'photos' });
      jobs.register('t.import', async () => {
        started();
        await new Promise((r) => setTimeout(r, 300));
        await jobs.enqueue('t.photo', {}, { patient: true });
        queued = true;
      });
      await mod.init();
      await jobs.enqueue('t.import', {});
      await running;
      const from = Date.now();
      await mod.close();
      expect(queued).toBe(true);
      expect(Date.now() - from).toBeLessThan(5000);
    });

    it('Redis лежит: сервер запускается, постановка задачи быстро отвечает ошибкой', async () => {
      const redis = deadRedis();
      await redis.soft((c) => c.get('x'));
      const jobs = create(redis);
      jobs.register('t', async () => undefined);
      const t0 = Date.now();
      await expect(jobs.enqueue('t', {})).rejects.toThrow(/Redis недоступен/);
      expect(Date.now() - t0).toBeLessThan(500);
      redis.client.disconnect();
    });
  });

  describe('Redis недоступен', () => {
    it('кэш и лимиты работают без него, лимит считается в памяти', async () => {
      const redis = deadRedis();
      expect(await redis.cacheGet('k')).toBeUndefined();
      await redis.cacheSet('k', 1, 10);
      expect(redis.up).toBe(false);
      const limits = new RateLimitService(redis);
      for (let i = 0; i < 3; i++) await limits.hit('login', 'ip', 3, 60);
      await expect(limits.hit('login', 'ip', 3, 60)).rejects.toMatchObject({ status: 429 });
      await limits.hit('login', 'другой', 3, 60);
      await limits.reset('login', 'ip');
      await limits.hit('login', 'ip', 3, 60);
      redis.client.disconnect();
    });

    it('решение модератора не срывается из-за кэша каталога', async () => {
      const redis = deadRedis();
      await expect(catalogChanged(redis)).resolves.toBeUndefined();
      redis.client.disconnect();
    });

    it('счётчик без срока не закрывает доступ навсегда', async () => {
      const { client } = app.get(RedisService);
      await client.set('rl:t:x', 50);
      await expect(app.get(RateLimitService).hit('t', 'x', 3, 60)).rejects.toMatchObject({ status: 429 });
      expect(await client.ttl('rl:t:x')).toBeGreaterThan(0);
    });

    it('сообщение об ошибке уходит и без Redis, но не чаще раза в 10 минут', async () => {
      const alerts = app.get(ErrorAlertsService);
      const sent: string[] = [];
      vi.spyOn(alerts as never as { send(t: string): Promise<void> }, 'send').mockImplementation(async (t) => void sent.push(t));
      vi.spyOn(app.get(RedisService).client, 'set').mockRejectedValue(new Error('Connection is closed.'));
      await alerts.report({ source: 'api', where: 'GET /api/x', message: 'упало' });
      await alerts.report({ source: 'api', where: 'GET /api/y', message: 'упало снова' });
      expect(sent).toEqual([expect.stringMatching(/Redis недоступен[\s\S]*GET \/api\/x/)]);
    });
  });

  describe('импорт', () => {
    let sup: Agent;
    let supplierId: string;
    let server: Awaited<ReturnType<typeof fileServer>>;
    let photo: () => Promise<{ type: string; body: Buffer | string }>;

    beforeAll(async () => {
      server = await fileServer({ '/1.jpg': () => photo() });
    });
    afterAll(() => server.close());
    beforeEach(async () => {
      photo = async () => ({ type: 'image/jpeg', body: await jpeg(1) });
      const admin = await makeUser(app, 'admin@example.ru', 'admin');
      ({ agent: sup, supplierId } = await makeSupplier(app, admin, 'owner@sup.ru', '7707083893'));
    });

    const checked = async () => {
      const csv = [['Артикул модели', 'Название', 'Бренд', 'Категория', 'Пол', 'Описание', 'Специальности', 'SKU', 'Размер', 'Ростовка', 'Цвет', 'Цена, ₽', 'Старая цена, ₽', 'Остаток, шт', 'Вес, г', 'Длина, мм', 'Ширина, мм', 'Высота, мм', 'Фото (ссылки через |)'], ['MT-1101', 'Костюм «Хирург»', 'МедТекс', 'Костюмы', 'Унисекс', 'Скраб-костюм', 'Хирург', 'MT-1101-M', 'M', '170–176', 'Бирюзовый', 4590, 5290, 5, 600, 300, 250, 50, `${server.base}/1.jpg`]].map((r) => r.join(';')).join('\n');
      const res = await sup.post('/api/supplier/import/file').set('Origin', ORIGIN).attach('file', Buffer.from(csv), 'catalog.csv');
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return res.body.id as string;
    };
    const status = async (id: string) => (await prisma.importJob.findUniqueOrThrow({ where: { id } })).status;

    it('прерванная запись продолжается только после перезапуска, вторая копия её не начинает', async () => {
      const imports = app.get(ImportService);
      const id = await checked();
      expect(await status(id)).toBe('checked');
      await prisma.importJob.update({ where: { id }, data: { status: 'applying', stepAt: new Date() } });
      await imports.apply(id);
      expect(await status(id)).toBe('applying');
      await imports.apply(id, true);
      expect(await status(id)).toBe('applied');
      const products = await prisma.product.count({ where: { supplierId } });
      expect(products).toBeGreaterThan(0);
      await imports.apply(id, true);
      expect(await prisma.product.count({ where: { supplierId } })).toBe(products);
    });

    it('импорт, брошенный больше двух часов назад, закрывается; идущий — нет', async () => {
      const make = (stepAgo: number | null, createdAgo: number) =>
        prisma.importJob.create({ data: { supplierId, source: 'file', status: 'applying', fileName: 'x.xlsx', createdAt: new Date(Date.now() - createdAgo), stepAt: stepAgo === null ? null : new Date(Date.now() - stepAgo) } });
      const dead = await make(3 * HOUR, 4 * HOUR);
      const old = await make(null, 3 * HOUR);
      const live = await make(HOUR, 4 * HOUR);
      // Ждёт очереди — это не обрыв
      const waiting = await make(null, HOUR);
      await prisma.importJob.update({ where: { id: waiting.id }, data: { status: 'queued' } });
      await app.get(ImportService).closeInterrupted();
      expect([await status(dead.id), await status(old.id), await status(live.id), await status(waiting.id)]).toEqual(['failed', 'failed', 'applying', 'queued']);
    });

    it('очередь недоступна — импорт сразу помечен неудачным, а не «в очереди»', async () => {
      const jobs = app.get(JobsService) as unknown as { inline: boolean };
      vi.spyOn(app.get(JobsService), 'enqueue').mockRejectedValue(new Error('Redis недоступен'));
      jobs.inline = false;
      try {
        const res = await sup.post('/api/supplier/import/file').set('Origin', ORIGIN).attach('file', Buffer.from('a;b\n1;2'), 'x.csv');
        expect(res.status).toBe(503);
        expect(await prisma.importJob.findFirstOrThrow()).toMatchObject({ status: 'failed' });
      } finally {
        jobs.inline = true;
      }
    });

    it('проверка импорта не смогла начаться (перезапускалась база) — очередь повторит её', async () => {
      const enqueue = vi.spyOn(app.get(JobsService), 'enqueue').mockResolvedValue(undefined);
      await prisma.supplier.update({ where: { id: supplierId }, data: { status: 'active', ymlFeedUrl: 'https://example.ru/feed.xml' } });
      await app.get(ImportService).syncFeed(supplierId);
      expect(enqueue).toHaveBeenCalledWith('import:check', expect.anything(), expect.objectContaining({ attempts: 5 }));
    });

    it('фид не встал в очередь — срок следующего запуска не сдвигается; прерванная проверка пустого фида остатки не обнуляет', async () => {
      const imports = app.get(ImportService);
      await prisma.supplier.update({ where: { id: supplierId }, data: { status: 'active', ymlFeedUrl: 'https://example.ru/feed.xml' } });
      const jobs = app.get(JobsService) as unknown as { inline: boolean };
      const enqueue = vi.spyOn(app.get(JobsService), 'enqueue').mockRejectedValue(new Error('Redis недоступен'));
      jobs.inline = false;
      try {
        expect(await imports.syncDueFeeds()).toEqual([]);
        expect((await prisma.supplierFeedSchedule.findUnique({ where: { supplierId } }))?.lastRunAt ?? null).toBeNull();
        enqueue.mockResolvedValue(undefined);
        expect(await imports.syncDueFeeds()).toEqual([supplierId]);
        expect((await prisma.supplierFeedSchedule.findUniqueOrThrow({ where: { supplierId } })).lastRunAt).not.toBeNull();

        enqueue.mockClear();
        const empty = await prisma.importJob.create({ data: { supplierId, source: 'yml', autoApply: true, status: 'checked', totalRows: 3, errorRows: 3, payload: [] } });
        await imports.check(empty.id, true);
        expect(enqueue).not.toHaveBeenCalled();
      } finally {
        jobs.inline = true;
      }
    });

    it('очередь отдала импорт второй раз, пока первый ещё идёт, — вторая копия уходит', async () => {
      const imports = app.get(ImportService) as unknown as { alone(id: string, run: () => Promise<void>): Promise<void> };
      let release!: () => void;
      const first = imports.alone('x', () => new Promise<void>((r) => (release = r)));
      const second = vi.fn(async () => undefined);
      await imports.alone('x', second);
      expect(second).not.toHaveBeenCalled();
      release();
      await first;
      await imports.alone('x', second);
      expect(second).toHaveBeenCalledTimes(1);
    });

    it('сервер с фото споткнулся: задача повторяется, в отчёт попадает только последняя неудача', async () => {
      const brand = await prisma.brand.create({ data: { name: 'МедТекс', slug: 'medteks' } });
      const cat = await prisma.category.findFirstOrThrow({ where: { slug: 'kostyumy' } });
      const product = await prisma.product.create({ data: { supplierId, brandId: brand.id, categoryId: cat.id, title: 'Халат', slug: `h-${randomUUID()}`, gender: 'unisex' } });
      const job = await prisma.importJob.create({ data: { supplierId, source: 'file', status: 'applied', fileName: 'x.xlsx' } });
      const imports = app.get(ImportService) as unknown as { fetchPhoto(d: object, last: boolean): Promise<void> };
      const d = { jobId: job.id, productId: product.id, url: 'http://127.0.0.1:1/1.jpg' };
      await expect(imports.fetchPhoto(d, false)).rejects.toMatchObject({ transient: true });
      await imports.fetchPhoto(d, true);
      await imports.fetchPhoto({ ...d, url: `${server.base}/1.jpg` }, false);
      expect(await prisma.productMedia.count({ where: { productId: product.id } })).toBe(1);
    });
  });

  describe('московские даты', () => {
    it('вечер по UTC — уже следующий день в Москве, границы месяца московские', () => {
      const d = '2026-12-31T22:30:00Z';
      expect(dateRu(d)).toBe('1 января');
      expect(timeRu(d)).toBe('01:30');
      expect(mskParts(d)).toMatchObject({ year: 2027, month: 0, date: 1 });
      expect(mskMonthStart(2026, 12).toISOString()).toBe('2026-12-31T21:00:00.000Z');
      expect(mskInput(d)).toBe('2027-01-01T01:30');
      expect(fromMskInput(mskInput(d)).toISOString()).toBe('2026-12-31T22:30:00.000Z');
    });
  });
});
