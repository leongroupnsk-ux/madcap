import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { isIP } from 'node:net';
import type { CaptchaGate } from './captcha.service';
import { RedisService } from './redis.service';

/** С капчей жёсткий потолок выше обычного лимита во столько раз — от перебора с решёнными капчами */
const CAPTCHA_HARD_FACTOR = 4;

/** Порог, после которого нужна капча: «чуть ниже» лимита (5 → 4, 10 → 8, 20 → 16, 3 → 2). */
export const captchaThreshold = (limit: number) => Math.max(1, limit - Math.max(1, Math.floor(limit / 5)));

/** Адрес для счётчика. IPv6 — сетью /64: её целиком выдают одному абоненту, и на каждую попытку у него нашёлся бы новый адрес */
export function ipNet(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const v4 = /^::ffff:([\d.]+)$/i.exec(ip);
  if (v4) return v4[1];
  const [left, right] = ip.split('::').map((part) => (part ? part.split(':') : []));
  const groups = right ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/** Счётчик попыток в фиксированном окне. Ключи: rl:<действие>:<субъект>. Без Redis считаем в памяти процесса. */
@Injectable()
export class RateLimitService {
  private readonly memory = new Map<string, { count: number; until: number }>();

  constructor(private readonly redis: RedisService) {}

  /**
   * Прибавить попытку: сколько их в текущем окне и через сколько секунд окно закончится. Срок ставится вместе со
   * счётчиком: счётчик без срока закрыл бы доступ навсегда.
   */
  async count(key: string, windowSec: number): Promise<{ count: number; ttl: number }> {
    const res = await this.redis.soft((c) => c.multi().set(key, 0, 'EX', windowSec, 'NX').incr(key).ttl(key).exec());
    const count = res?.[1]?.[1];
    if (typeof count === 'number') {
      const ttl = Number(res![2][1]);
      // Счётчик без срока мог остаться от прежней версии, которая ставила срок отдельной командой
      if (ttl < 0) await this.redis.soft((c) => c.expire(key, windowSec));
      return { count, ttl: ttl < 0 ? windowSec : Math.max(1, ttl) };
    }
    // Без ограничений оставлять нельзя: при упавшем Redis можно было бы перебирать пароли
    const now = Date.now();
    if (this.memory.size > 10_000) for (const [k, v] of this.memory) if (v.until <= now) this.memory.delete(k);
    let m = this.memory.get(key);
    if (!m || m.until <= now) this.memory.set(key, (m = { count: 0, until: now + windowSec * 1000 }));
    m.count++;
    return { count: m.count, ttl: Math.max(1, Math.ceil((m.until - now) / 1000)) };
  }

  /**
   * Без капчи (или когда она выключена) — 429 после limit попыток, как раньше.
   * С включённой капчей: после порога captchaThreshold(limit) запрос проходит только с верным токеном
   * (иначе 429 + code captcha_required), а 429 без вариантов — лишь после limit × 4.
   * subject — чьи попытки: адрес (считается через ipNet), почта, id.
   */
  async hit(action: string, subject: string, limit: number, windowSec: number, captcha?: CaptchaGate): Promise<void> {
    const { count, ttl } = await this.count(`rl:${action}:${ipNet(subject)}`, windowSec);
    if (captcha?.enabled) {
      if (count <= captchaThreshold(limit)) return;
      if (count > limit * CAPTCHA_HARD_FACTOR) throw this.tooMany(ttl);
      await captcha.require();
      return;
    }
    if (count > limit) throw this.tooMany(ttl);
  }

  async reset(action: string, subject: string): Promise<void> {
    const key = `rl:${action}:${ipNet(subject)}`;
    this.memory.delete(key);
    await this.redis.soft((c) => c.del(key));
  }

  private tooMany(ttl: number) {
    return new HttpException({ message: `Слишком много попыток. Повторите через ${Math.ceil(ttl / 60)} мин.` }, HttpStatus.TOO_MANY_REQUESTS);
  }
}
