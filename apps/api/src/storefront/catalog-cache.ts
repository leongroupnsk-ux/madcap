import type { RedisService } from '../common/redis.service';

/**
 * Версия кэша каталога: меняется, когда товар появляется на витрине или исчезает с неё
 * (модерация, снятие с витрины, выплаты поставщика). Остальное устаревает по TTL (≤ 30 с).
 */
export const CATALOG_VERSION_KEY = 'catalog:ver';
/** Увеличить, когда меняется вид любого значения в кэше каталога: старая и новая версии сайта не должны читать записи друг друга */
export const CATALOG_CACHE_FORMAT = 2;

export async function catalogChanged(redis: RedisService) {
  // Без Redis нет и кэша: сбой здесь не должен срывать уже записанное решение модератора и уведомление о нём
  await redis.soft((c) => c.incr(CATALOG_VERSION_KEY));
}
