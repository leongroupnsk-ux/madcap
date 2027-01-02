import type { User } from '@prisma/client';
import type { RateLimitService } from '../common/rate-limit.service';
import { verifyTotp } from './totp';

/** Дольше, чем код подходит: шаг 30 секунд и по одному соседнему с каждой стороны */
const USED_SEC = 120;

/**
 * Подходит ли код из приложения: null — да, иначе что сказать человеку. Принятый код второй раз не подойдёт: тот, что ввели при
 * входе, не сменит счёт для выплат и не выключит вход с кодом.
 */
export async function codeProblem(limits: RateLimitService, user: Pick<User, 'id' | 'totpSecret'>, code: string): Promise<string | null> {
  if (!user.totpSecret || !verifyTotp(user.totpSecret, code)) return 'Неверный код';
  const { count } = await limits.count(`code-used:${user.id}:${code.replace(/\s/g, '')}`, USED_SEC);
  return count > 1 ? 'Этот код уже использован. Дождитесь следующего: он меняется каждые 30 секунд.' : null;
}
