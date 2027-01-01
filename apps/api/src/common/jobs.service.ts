import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Queue, Worker, type Job } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { config } from '../config';
import { reasonOf } from './external';
import { RedisService } from './redis.service';

/** resumed — задачу прервал перезапуск, и она выполняется снова; last — попыток больше не будет */
export type JobRun = { resumed: boolean; last: boolean };
type Handler = (data: any, run: JobRun) => Promise<void>;

/**
 * Очереди раздельные, чтобы зависший внешний сервис занимал только свою: лежащая почта не останавливает отмену
 * неоплаченных заказов и возвраты денег, импорт — письма, а Telegram — почту.
 */
const LANES = {
  main: { queue: 'aesculap', concurrency: 4 },
  orders: { queue: 'aesculap-orders', concurrency: 2 },
  mail: { queue: 'aesculap-mail', concurrency: 3 },
  telegram: { queue: 'aesculap-telegram', concurrency: 2 },
  /** Фото из импорта: у большого каталога это десятки тысяч задач на часы */
  photos: { queue: 'aesculap-photos', concurrency: 4 },
  /** Преобразование роликов: минуты процессора и сотни мегабайт памяти на каждый, поэтому строго по одному */
  video: { queue: 'aesculap-video', concurrency: 1 },
  /** Сигналы сотрудникам: о заявке обещаем сказать за минуту, а длинный импорт или молчащий СДЭК занимают свою очередь надолго */
  staff: { queue: 'aesculap-staff', concurrency: 1 },
} as const;
type Lane = keyof typeof LANES;

/** Дольше этого запуск повторяющейся задачи считаем зависшим: следующий стартует, а в журнал идёт ошибка */
const REPEAT_STUCK_MS = 30 * 60_000;
/** Сколько записей о завершённых задачах хранить; старше — удаляются по мере выполнения */
const KEEP_DONE = 1000;
const KEEP_FAILED = 5000;
/** Постановка задачи не ждёт Redis дольше этого: её ставят и из запросов покупателей */
const ENQUEUE_TIMEOUT_MS = 3000;
const SHUTDOWN_MS = 7000;
/** Столько перезапусков сервера переживает одна задача (долгий импорт); дальше считаем, что она сама его и роняет */
const MAX_STALLED = 3;
/** Фоновая задача ждёт вернувшийся Redis столько, запрос покупателя — нисколько */
const PATIENCE_MS = 10 * 60_000;

const deadline = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: Redis не ответил за ${ms / 1000} с`)), ms)))]).finally(() => clearTimeout(timer));
};

/**
 * Фоновые задачи на BullMQ (импорт, медиа, синк YML).
 * JOBS_INLINE=1 — выполнять сразу в процессе (тесты), без очереди.
 */
@Injectable()
export class JobsService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Jobs');
  private readonly handlers = new Map<string, { run: Handler; lane: Lane }>();
  private readonly failureHooks: ((name: string, reason: string) => void)[] = [];
  private readonly queues = new Map<Lane, Queue>();
  private readonly workers: Worker[] = [];
  /** Повторяющиеся задачи и начало их текущего запуска */
  private readonly repeating = new Set<string>();
  private readonly running = new Map<string, number>();
  private readonly retries = new Set<NodeJS.Timeout>();
  /** Задачи, о которых вызвавшему сообщили «не поставлена»: Redis мог принять их позже, выполнять их уже нельзя */
  private readonly abandoned = new Set<string>();
  private pausedUntil = 0;
  private stopped = false;
  private lastRedisError = 0;
  readonly inline = process.env.JOBS_INLINE === '1';

  constructor(private readonly redis: RedisService) {}

  register(name: string, handler: Handler, opts: { lane?: Lane } = {}) {
    this.handlers.set(name, { run: handler, lane: opts.lane ?? 'main' });
  }

  private lane(name: string): Lane {
    const h = this.handlers.get(name);
    if (!h) throw new Error(`Нет обработчика задачи ${name}`);
    return h.lane;
  }

  /** Очередь — сразу: модули в своих onModuleInit ставят повторяющиеся задачи (repeat) */
  async onModuleInit() {
    if (this.inline) return;
    for (const [lane, { queue }] of Object.entries(LANES) as [Lane, (typeof LANES)[Lane]][]) {
      // У постановки задач своё соединение: без Redis она должна быстро ответить ошибкой, а не ждать его вечно
      const q = new Queue(queue, { connection: { url: config.redisUrl, maxRetriesPerRequest: 2, connectTimeout: 5000 } });
      q.on('error', (e) => this.redisError(e));
      this.queues.set(lane, q);
    }
    await this.trimDone().catch((e: Error) => this.logger.warn(`старые записи очереди не удалены: ${e.message}`));
  }

  /** Соединение с Redis пропало: оно восстановится само, а строка в журнале нужна одна, не сотня в минуту */
  private redisError(e: Error) {
    if (Date.now() - this.lastRedisError < 60_000) return;
    this.lastRedisError = Date.now();
    this.logger.error(`Redis: ${e.message}`);
  }

  /**
   * Повторяющиеся задачи раньше не удаляли записи о выполнении, и их накопились сотни тысяч. Убираем порциями до
   * запуска обработчиков: иначе первая же завершённая задача удаляла бы все сразу одним скриптом, и Redis стоял бы.
   */
  private async trimDone() {
    for (const q of this.queues.values()) {
      for (let n = await deadline(q.getCompletedCount(), ENQUEUE_TIMEOUT_MS, 'очередь'); n > KEEP_DONE; ) {
        const removed = (await q.clean(0, 1000, 'completed')).length;
        if (!removed) break;
        n -= removed;
      }
    }
  }

  /**
   * Обработчик очереди — только когда все модули зарегистрировали свои задачи. Раньше он запускался в onModuleInit,
   * и задача, подошедшая к сроку во время перезапуска, падала с «Нет обработчика задачи» (так при каждой выкладке).
   */
  onApplicationBootstrap() {
    if (this.inline) return;
    for (const { queue, concurrency } of Object.values(LANES)) {
      const worker = new Worker(queue, (job: Job) => this.process(job), { connection: { url: config.redisUrl, maxRetriesPerRequest: null }, concurrency, maxStalledCount: MAX_STALLED });
      worker.on('error', (e) => this.redisError(e));
      worker.on('failed', (job, err) => {
        const reason = reasonOf(err);
        this.logger.error(`${job?.name} #${job?.id}: ${reason}`);
        // Сообщение об ошибке — только когда попытки кончились: промежуточные сбои задача переживает сама
        if (!job || job.attemptsMade >= (job.opts.attempts ?? 1) || /stalled/.test(err.message)) for (const hook of this.failureHooks) hook(job?.name ?? 'неизвестная задача', reason);
      });
      this.workers.push(worker);
    }
  }

  private async process(job: Job) {
    if (job.id && this.abandoned.delete(job.id)) return;
    const handler = this.handlers.get(job.name);
    if (!handler) throw new Error(`Нет обработчика задачи ${job.name}`);
    const run: JobRun = { resumed: job.stalledCounter > 0, last: job.attemptsMade + 1 >= (job.opts.attempts ?? 1) };
    if (!this.repeating.has(job.name)) return handler.run(job.data, run);
    await this.runRepeating(job.name, () => handler.run(job.data, run));
  }

  /** Прошлый запуск той же задачи ещё идёт — этот пропускаем: иначе медленный сервис занял бы всю очередь её копиями */
  async runRepeating(name: string, run: () => Promise<void>) {
    const now = Date.now();
    const since = this.running.get(name);
    if (since && now - since < REPEAT_STUCK_MS) return;
    if (since) this.logger.error(`${name}: прошлый запуск идёт дольше ${REPEAT_STUCK_MS / 60_000} минут, начинаем новый`);
    this.running.set(name, now);
    try {
      await run();
    } finally {
      if (this.running.get(name) === now) this.running.delete(name);
    }
  }

  /** Задача упала окончательно, все попытки исчерпаны (monitoring/error-alerts.service.ts) */
  onFinalFailure(hook: (name: string, reason: string) => void) {
    this.failureHooks.push(hook);
  }

  /**
   * Поставить задачу. Redis недоступен — ошибка не позже чем через 3 секунды, и тогда задача точно не выполнится.
   * drop — не хранить запись после выполнения. patient — для фоновых задач: дождаться Redis (до 10 минут). Если за это
   * время сервер остановят, ждущая задача останется незавершённой, и очередь отдаст её следующему запуску.
   * once — пока такая задача ждёт или выполняется, вторую не ставим; только для задач, которые безвредно выполнить и после ошибки постановки.
   */
  async enqueue(name: string, data: unknown, opts: { attempts?: number; backoffMs?: number; drop?: boolean; patient?: boolean; once?: string } = {}) {
    const lane = this.lane(name);
    if (this.inline) {
      await this.handlers.get(name)!.run(data, { resumed: false, last: true });
      return;
    }
    const until = Date.now() + (opts.patient ? PATIENCE_MS : 0);
    for (;;) {
      try {
        return await this.add(this.queues.get(lane)!, name, data, opts);
      } catch (e) {
        if (Date.now() >= until) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  private async add(queue: Queue, name: string, data: unknown, opts: { attempts?: number; backoffMs?: number; drop?: boolean; once?: string }) {
    if (!this.redis.up || Date.now() < this.pausedUntil) throw new Error(`${name}: Redis недоступен`);
    const jobId = randomUUID();
    const added = queue.add(name, data, {
      jobId,
      ...(opts.once ? { deduplication: { id: opts.once } } : {}),
      attempts: opts.attempts ?? 3,
      backoff: { type: 'exponential', delay: opts.backoffMs ?? 5000 },
      removeOnComplete: opts.drop ? true : KEEP_DONE,
      removeOnFail: opts.drop ? true : KEEP_FAILED,
    });
    try {
      await deadline(added, ENQUEUE_TIMEOUT_MS, name);
    } catch (e) {
      // Команда уже отправлена и выполнится, когда Redis очнётся. Вызвавший к тому времени обойдётся без очереди —
      // например, отправит письмо сам, — и задача сделала бы то же второй раз
      // С once повтор второй задачи не создаст, он найдёт эту же: пропустить её — значит не выполнить вовсе
      if (!opts.once) this.abandoned.add(jobId);
      this.pausedUntil = Date.now() + ENQUEUE_TIMEOUT_MS;
      throw e;
    }
  }

  /** Данные задач, которые ещё ждут или выполняются (и прерванных: очередь отдаст их снова). null — узнать не у кого */
  async unfinished(name: string): Promise<unknown[] | null> {
    if (this.inline) return null;
    const jobs = await deadline(this.queues.get(this.lane(name))!.getJobs(['active', 'waiting', 'delayed', 'prioritized']), ENQUEUE_TIMEOUT_MS, name).catch(() => null);
    return jobs && jobs.filter((j) => j?.name === name).map((j) => j.data);
  }

  /** Повторяющаяся задача (cron). В inline-режиме не планируется. */
  async repeat(name: string, everyMs: number) {
    if (this.inline) return;
    this.lane(name); // нет обработчика — ошибка сразу, при запуске
    this.repeating.add(name);
    // Запуск API расписания не ждёт: без Redis дюжина задач по три секунды каждая держала бы сайт полминуты
    void this.schedule(name, everyMs);
  }

  /** Redis при запуске может быть недоступен: API всё равно стартует, а расписание встанет, когда он вернётся */
  private async schedule(name: string, everyMs: number) {
    const lane = this.lane(name);
    try {
      const template = { name, data: {}, opts: { removeOnComplete: KEEP_DONE, removeOnFail: KEEP_FAILED } };
      await deadline(this.queues.get(lane)!.upsertJobScheduler(name, { every: everyMs }, template), ENQUEUE_TIMEOUT_MS, name);
      // Задача переехала в другую очередь — старое расписание запускало бы её второй раз
      for (const [other, q] of this.queues) if (other !== lane) await deadline(q.removeJobScheduler(name), ENQUEUE_TIMEOUT_MS, name);
    } catch (e) {
      if (this.stopped) return;
      this.redisError(new Error(`расписание не поставлено, повторяем каждые 10 с: ${(e as Error).message}`));
      const t = setTimeout(() => (this.retries.delete(t), void this.schedule(name, everyMs)), 10_000);
      this.retries.add(t);
    }
  }

  /**
   * Остановка ждёт текущие задачи, но не бесконечно: без Redis закрытие очереди не заканчивается никогда, а docker через
   * 10 секунд убивает процесс. Недоделанную задачу очередь отдаст следующему запуску (JobRun.resumed).
   */
  async onModuleDestroy() {
    this.stopped = true;
    for (const t of this.retries) clearTimeout(t);
    const closed = Promise.all(this.workers.map((w) => w.close())).then(() => Promise.all([...this.queues.values()].map((q) => q.close())));
    let timer!: NodeJS.Timeout;
    const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), SHUTDOWN_MS)));
    const result = await Promise.race([closed, late]).catch((e: Error) => e);
    clearTimeout(timer);
    if (result === 'late' || result instanceof Error) this.logger.warn(`очередь не закрылась (${result instanceof Error ? result.message : `ждали ${SHUTDOWN_MS / 1000} с`}), останавливаемся так`);
  }
}
