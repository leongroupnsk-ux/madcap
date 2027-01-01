import 'server-only';
import { supportContacts, supportEnv, type SupportContacts } from '@aesculap/shared/support';
import { cache } from 'react';
import { within } from './within';

const API = process.env.API_INTERNAL_URL ?? 'http://localhost:4100';

type PublicConfig = { metrikaId: number | null; support: SupportContacts | null };

/**
 * Публичные настройки сайта из API: номер счётчика и контакты поддержки, кэш 5 минут. Их ждёт корневой макет, то есть
 * каждая страница вместе с экранами ошибок, поэтому ошибок здесь не бывает, а ожидание — не дольше двух секунд.
 * API не ответил — контакты из окружения сайта.
 */
export const publicConfig = cache(async (): Promise<PublicConfig> => {
  const data = await within(
    2_000,
    fetch(`${API}/api/public-config`, { next: { revalidate: 300 } }).then((r) => (r.ok ? (r.json() as Promise<Partial<PublicConfig>>) : null)),
  );
  return {
    metrikaId: typeof data?.metrikaId === 'number' ? data.metrikaId : null,
    support: data?.support === undefined ? supportContacts(supportEnv(process.env)) : data.support,
  };
});
