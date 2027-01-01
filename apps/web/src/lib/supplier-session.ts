import 'server-only';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { ApiUnavailableError, serverApi } from './server-api';
import type { SupplierMe } from './types';

type SupplierAccess = { me: SupplierMe | null; /** Почему закрыто, если это поправимо: почта не подтверждена */ hint?: string; /** Кабинет закрыт площадкой; причину видит только сотрудник этого поставщика */ blocked: { reason: string | null } | null };

/** Кто пришёл в кабинет: сотрудник поставщика, сотрудник заблокированного или посторонний. Сбой API — экран «Не получилось загрузить», а не «нет доступа» */
export const supplierAccess = cache(async (): Promise<SupplierAccess> => {
  const { status, data, error } = await serverApi<SupplierMe>('/supplier/me');
  if (status === 401) redirect('/supplier/login');
  if (data) return { me: data, blocked: null };
  if (status !== 403) throw new ApiUnavailableError(status);
  return { me: null, hint: error?.code === 'email_unverified' ? error.message : undefined, blocked: error?.code === 'supplier_blocked' ? { reason: error.reason ?? null } : null };
});

/**
 * Контекст поставщика для серверных страниц кабинета. Лэйаут и страница рендерятся
 * параллельно, поэтому редирект нужен в каждой точке входа, а не только в лэйауте.
 */
export async function requireSupplier(): Promise<SupplierMe | null> {
  const { me, blocked } = await supplierAccess();
  if (blocked) redirect('/supplier/blocked');
  return me;
}
