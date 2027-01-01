import 'server-only';
import { cookies, headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { within } from './within';

const API = process.env.API_INTERNAL_URL ?? 'http://localhost:4100';
/** Дольше страница не ждёт: показывает экран «Не получилось загрузить» с повтором */
const API_TIMEOUT_MS = 15_000;

/** Что API сказал об отказе. reason — причина словами сотрудника, есть только у части отказов (кабинет заблокирован) */
export type ApiProblem = { message: string; code?: string; reason?: string };

/** Тело отказа. Пустое, не JSON (страница прокси) или без message — причины нет, остаётся код ответа */
async function readProblem(res: Response): Promise<ApiProblem | undefined> {
  const text = await within(API_TIMEOUT_MS, res.text());
  try {
    const body = JSON.parse(text ?? '') as Record<string, unknown> | null;
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const message = str(body?.message);
    return message ? { message, code: str(body?.code), reason: str(body?.reason) } : undefined;
  } catch {
    return undefined;
  }
}

/** Запрос к API из серверного компонента с cookie сессии пользователя. При отказе — error с сообщением и кодом из ответа. */
export async function serverApi<T>(path: string): Promise<{ status: number; data: T | null; error?: ApiProblem }> {
  const sid = (await cookies()).get('sid')?.value;
  const h = await headers();
  // User-Agent браузера — для счётчика просмотров товара (роботы не считаются); адрес покупателя (его ставит Caddy) —
  // для лимитов на IP и того же счётчика: без него все запросы страниц приходят в API с адреса сайта
  const ua = h.get('user-agent')?.slice(0, 400);
  const ip = h.get('x-forwarded-for');
  const res = await within(API_TIMEOUT_MS, fetch(`${API}/api${path}`, {
    headers: { ...(sid ? { cookie: `sid=${sid}` } : {}), ...(ua ? { 'X-Client-UA': ua } : {}), ...(ip ? { 'X-Forwarded-For': ip } : {}) },
    cache: 'no-store',
  }));
  if (!res) return { status: 503, data: null };
  if (!res.ok) return { status: res.status, data: null, error: await readProblem(res) };
  // Ответ null контроллер Nest отдаёт пустым телом (200, Content-Length: 0) — например, /me/capsule без капсулы.
  // res.json() на пустом теле падает «Unexpected end of JSON input» и роняет всю страницу (найдено e2e на /account).
  const text = await within(API_TIMEOUT_MS, res.text());
  if (text === null) return { status: 503, data: null };
  return { status: res.status, data: text ? (JSON.parse(text) as T) : null };
}

/** Ответы API, при которых страницы действительно нет: такого товара, раздела, заказа или запрос неверный. */
const MISSING = new Set([400, 403, 404, 410]);

/**
 * Данных для страницы нет: 404 — только если API так и ответил. Сбой API (5xx, недоступен, 429) — ошибка страницы
 * с кодом 500 и экраном «Не получилось загрузить» (components/ErrorScreen.tsx). Раньше любой сбой становился 404: при
 * перегрузке или перезапуске API поисковик видел «страницы нет» и мог убрать её из выдачи (docs/LOAD.md).
 */
export function pageMissing(status: number): never {
  if (MISSING.has(status) || (status >= 200 && status < 300)) notFound();
  throw new ApiUnavailableError(status);
}

/** Заголовок вкладки, когда данных нет. «Не найден» — только если API так и ответил: при сбое на экране «Не получилось загрузить» */
export const missingTitle = (status: number, notFound: string) => (MISSING.has(status) ? notFound : 'Не получилось загрузить страницу');

/** Вход с возвратом туда, где человек был. Адрес страницы известен только в админке (middleware.ts) */
export async function loginPath(): Promise<string> {
  const h = await headers();
  const at = h.get('x-pathname');
  return at ? `/login?next=${encodeURIComponent(`${at}${h.get('x-search') ?? ''}`)}` : '/login';
}

/**
 * Данные, без которых страницу не показать. Нет их — 404 или экран ошибки с повтором, а не «здесь пока пусто».
 * Сессия кончилась — на вход: макет раздела отправляет туда же, но страница собирается одновременно с ним, и её ошибка
 * ушла бы дежурному как сбой.
 */
export async function pageData<T>(path: string): Promise<T> {
  const { data, status } = await serverApi<T>(path);
  if (status === 401) redirect(path.startsWith('/supplier/') ? '/supplier/login' : await loginPath());
  if (data === null) pageMissing(status);
  return data;
}

/** API не ответил странице. instrumentation.ts не сообщает о 5xx: о своём сбое API сообщил сам, а недоступный API — ops/health-alert.sh */
export class ApiUnavailableError extends Error {
  constructor(readonly status: number) {
    super(`API недоступен: ${status}`);
    this.name = 'ApiUnavailableError';
  }
}
