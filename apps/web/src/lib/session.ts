import 'server-only';
import { cookies } from 'next/headers';
import { cache } from 'react';
import { ApiUnavailableError } from './server-api';
import { within } from './within';

export type SessionUser = {
  id: string;
  email: string;
  phone?: string | null;
  staffRole?: 'owner' | 'moderator' | 'editor' | 'support' | 'stylist' | null;
  role: 'buyer' | 'supplier_staff' | 'admin';
  emailVerified: boolean;
  /** Кабинет и админка открыты: почта подтверждена и, если доступ выдали уже существующему аккаунту, задан новый пароль */
  accessOpen: boolean;
  hasCapsule?: boolean;
  totpEnabled?: boolean;
  /** Сотруднику обязателен код входа: выключить его нельзя */
  twofaRequired?: boolean;
  /** …и он ещё не включён — админка закрыта до настройки (/admin/security) */
  twofaSetupRequired?: boolean;
};

const API = process.env.API_INTERNAL_URL ?? 'http://localhost:4100';

/** null — не вошёл, undefined — узнать не удалось: API недоступен или перегружен. Один запрос на рендер (шапка, лэйаут, страница). */
const load = cache(async (): Promise<SessionUser | null | undefined> => {
  const sid = (await cookies()).get('sid')?.value;
  if (!sid) return null;
  const res = await within(10_000, fetch(`${API}/api/auth/me`, { headers: { cookie: `sid=${sid}` }, cache: 'no-store' }));
  if (res?.status === 401) return null;
  if (!res?.ok) return undefined;
  return (await within(10_000, res.json() as Promise<{ user: SessionUser }>))?.user;
});

/** Текущий пользователь на сервере: cookie сессии пробрасывается в API. Сбой API — как гость: шапка и витрина открываются. */
export const getSessionUser = async (): Promise<SessionUser | null> => (await load()) ?? null;

/** Для страниц только для вошедших: при сбое API — экран «Не получилось загрузить», а не форма входа. null — действительно не вошёл. */
export async function getSessionUserOrFail(): Promise<SessionUser | null> {
  const user = await load();
  if (user === undefined) throw new ApiUnavailableError(503);
  return user;
}
