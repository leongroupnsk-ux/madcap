import type { User } from '@prisma/client';
import type { Request, Response } from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config';

const COOKIE = 'known';
const DAYS = 180;
/** Аккаунтов на один браузер: общий компьютер в ординаторской. Вошли в шестой — первый снова считается незнакомым */
const KEEP = 5;

type Account = Pick<User, 'id' | 'totpEnabledAt'>;

/** Свой ключ из общего секрета: подпись cookie не должна подойти к ссылкам отписки, и наоборот */
const key = createHmac('sha256', config.newsletter.secret).update('known-browser').digest();

/** Включили код входа или настроили его заново — отметка прежняя не подходит: браузер в аккаунт с этим кодом ещё не входил */
const sign = (browser: string, u: Account) => createHmac('sha256', key).update(`${browser}:${u.id}:${u.totpEnabledAt?.getTime() ?? ''}`).digest('base64url');

/** «<номер браузера>.<подпись>.<подпись>…» — по подписи на аккаунт, последний вход первым */
function read(req: Request): { browser: string; marks: string[] } | null {
  const raw: unknown = req.cookies?.[COOKIE];
  const [browser, ...marks] = typeof raw === 'string' ? raw.split('.') : [];
  return browser && /^[\w-]{22}$/.test(browser) ? { browser, marks: marks.filter((m) => /^[\w-]{43}$/.test(m)).slice(0, KEEP) } : null;
}

/**
 * Номер браузера, если из него в этот аккаунт уже входили, иначе null. Войти без пароля он не помогает: по нему только
 * считают попытки отдельно от чужих — иначе посторонний, перебирая пароли, закрывал бы вход владельцу.
 */
export function knownBrowser(req: Request, user: Account | null): string | null {
  const c = user && read(req);
  if (!c) return null;
  const mark = Buffer.from(sign(c.browser, user));
  return c.marks.some((m) => timingSafeEqual(Buffer.from(m), mark)) ? c.browser : null;
}

/** Вход удался — отмечаем браузер. Выход из аккаунта отметку не снимает: она и нужна тому, кто входит снова */
export function rememberBrowser(req: Request, res: Response, user: Account): void {
  const c = read(req);
  const browser = c?.browser ?? randomBytes(16).toString('base64url');
  const mark = sign(browser, user);
  const marks = [mark, ...(c?.marks ?? []).filter((m) => m !== mark)].slice(0, KEEP);
  // Нужна только запросам входа и «Забыли пароль?», остальным адресам сайта браузер её не отправляет
  res.cookie(COOKIE, [browser, ...marks].join('.'), { httpOnly: true, secure: config.isProd, sameSite: 'lax', path: '/api/auth', maxAge: DAYS * 86_400_000 });
}
