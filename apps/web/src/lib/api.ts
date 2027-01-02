/** Клиентские запросы к API через /api (тот же origin). */
export type ApiError = { status: number; message: string; errors?: Record<string, string>; code?: string };

/** Событие окна: сотрудник что-то сделал в админке — меню пересчитывает, сколько ждёт решения */
export const ADMIN_DONE = 'admin:done';
/** Нажали пункт меню админки. Раздел, который уже открыт по этому же адресу, сам этого не заметит */
export const ADMIN_MENU = 'admin:menu';

/**
 * Что сказали последние отказы. Экраны хранят только текст ошибки, а кнопке «Повторить» (components/ui) нужно знать, поможет ли повтор.
 * signedOut — сессия кончилась, пока страница была открыта. final — отказы, после которых ответ будет тем же: нет прав, такой записи
 * или неверный адрес
 */
export const refused = { signedOut: false, final: new Set<string>() };

export async function api<T = unknown>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', extraHeaders?: Record<string, string>): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const json = body === undefined || isForm ? undefined : { 'Content-Type': 'application/json' };
  const res = await fetch(`/api${path}`, {
    method,
    // extraHeaders — например, X-Captcha-Token после ответа captcha_required
    headers: extraHeaders ? { ...json, ...extraHeaders } : json,
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    credentials: 'same-origin',
  });
  refused.signedOut = res.status === 401;
  if (res.ok && method !== 'GET' && path.startsWith('/admin/')) window.dispatchEvent(new Event(ADMIN_DONE));
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: ApiError = {
      status: res.status,
      message: typeof data.message === 'string' ? data.message : 'Что-то пошло не так. Попробуйте ещё раз.',
      errors: data.errors,
      code: data.code,
    };
    if (method === 'GET' && [400, 403, 404].includes(err.status) && data.message) refused.final.add(err.message);
    // Обязательный код входа ещё не включён (или правило включили, пока страница была открыта) — на страницу настройки
    if (err.code === 'twofa_setup_required' && typeof window !== 'undefined' && window.location.pathname !== '/admin/security') {
      window.location.assign('/admin/security');
    }
    // Поставщика заблокировали, пока кабинет был открыт: дальше любой раздел ответит тем же — показываем причину
    if (err.code === 'supplier_blocked' && typeof window !== 'undefined') window.location.assign('/supplier/blocked');
    throw err;
  }
  return data as T;
}

export const isApiError = (e: unknown): e is ApiError => typeof e === 'object' && e !== null && 'status' in e && 'message' in e;

/** Что показать человеку: первая ошибка по полям, иначе общий ответ сервера */
export const errorText = (e: unknown) => (isApiError(e) ? (Object.values(e.errors ?? {})[0] ?? e.message) : 'Нет связи с сервером');
