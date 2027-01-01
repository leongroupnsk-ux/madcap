/** Клиентские запросы к API через /api (тот же origin). */
export type ApiError = { status: number; message: string; errors?: Record<string, string>; code?: string };

/** Событие окна: сотрудник что-то сделал в админке — меню пересчитывает, сколько ждёт решения */
export const ADMIN_DONE = 'admin:done';
/** Нажали пункт меню админки. Раздел, который уже открыт по этому же адресу, сам этого не заметит */
export const ADMIN_MENU = 'admin:menu';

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
    // Обязательная 2FA ещё не включена (или правило включили, пока страница была открыта) — на страницу настройки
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
