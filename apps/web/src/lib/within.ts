/**
 * Ждёт ответ не дольше ms, дальше — null. Не AbortSignal в fetch: с ним React не объединяет одинаковые запросы одной
 * страницы, и API получал бы их по два раза. Без срока зависший API держал бы каждую страницу до пяти минут.
 */
export async function within<T>(ms: number, work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)))]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
