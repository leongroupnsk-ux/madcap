import { Suspense } from 'react';
import { publicConfig } from '@/lib/public-config';
import { MetrikaCounter } from './MetrikaCounter';

/**
 * Яндекс Метрика на публичных страницах (витрина, анкета, премиум); в кабинетах и админке не подключается.
 * Номер счётчика — из публичного конфига API (METRIKA_ID); без номера ничего не выводится.
 */
export async function Metrika() {
  const { metrikaId: id } = await publicConfig();
  if (!id) return null;
  return (
    // useSearchParams в счётчике требует границу Suspense, чтобы страница не теряла статическую отрисовку
    <Suspense fallback={null}>
      <MetrikaCounter id={id} />
    </Suspense>
  );
}
