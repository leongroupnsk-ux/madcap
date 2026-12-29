import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import Redis from 'ioredis';
import { config } from '../config';

/** После сбоя не обращаемся к Redis столько: иначе каждая страница ждала бы его заново на каждом запросе */
const PAUSE_MS = 3000;

@Injectable()
export class RedisService implements OnApplicationShutdown {
  private readonly logger = new Logger('Redis');
  private pausedUntil = 0;
  private lastError = 0;
  private started = false;
  /** Команда ждёт ответа не дольше двух секунд: завис Redis — сайт работает без него */
  readonly client = new Redis(config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2, connectTimeout: 5000, commandTimeout: 2000 });

  constructor() {
    // Переподключается клиент сам; без обработчика каждая попытка писала бы в журнал полный текст ошибки
    this.client.on('error', (e: Error) => this.note(e));
    this.client.once('ready', () => (this.started = true));
  }

  private note(e: Error) {
    if (Date.now() - this.lastError < 60_000) return;
    this.lastError = Date.now();
    this.logger.error(`Redis недоступен: ${e.message}`);
  }

  /** Отвечает ли Redis прямо сейчас. Пока он не ответил ни разу, считаем, что вот-вот ответит: API только запускается. */
  get up(): boolean {
    return Date.now() >= this.pausedUntil && (this.client.status === 'ready' || !this.started);
  }

  /** Команда, без которой можно обойтись (кэш, счётчики): Redis недоступен — null, ошибки не бросает */
  async soft<T>(run: (client: Redis) => Promise<T>): Promise<T | null> {
    if (!this.up) return null;
    try {
      return await run(this.client);
    } catch (e) {
      this.pausedUntil = Date.now() + PAUSE_MS;
      this.note(e as Error);
      return null;
    }
  }

  /** Значение из кэша; нет его, оно повреждено или Redis недоступен — undefined */
  async cacheGet<T>(key: string): Promise<T | undefined> {
    const raw = await this.soft((c) => c.get(key));
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  async cacheSet(key: string, value: unknown, ttlS: number): Promise<void> {
    await this.soft((c) => c.set(key, JSON.stringify(value), 'EX', ttlS));
  }

  /** Позже остальных: очередь при остановке ждёт идущие задачи, а им Redis ещё нужен */
  async onApplicationShutdown() {
    // Прощаться по-хорошему есть смысл только с живым соединением, иначе ответа не дождаться
    if (this.client.status === 'ready') await this.client.quit().catch(() => this.client.disconnect());
    else this.client.disconnect();
  }
}
