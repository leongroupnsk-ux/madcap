'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect } from 'react';
import { CONSENT_EVENT, analyticsAllowed } from '@/lib/consent';
import { metrikaHit, startMetrika, stopMetrika } from '@/lib/metrika';
import { counted } from '@/lib/page-address';

/**
 * Счётчик Метрики на клиенте: ждёт согласия на аналитические cookie (уже данного или из баннера в этой вкладке),
 * затем грузит tag.js и шлёт хиты на каждый переход. Без согласия — ни скрипта, ни запросов. На страницах заказа и при
 * переходе в кабинет, где счётчика нет, останавливается.
 */
export function MetrikaCounter({ id }: { id: number }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const search = params.toString();
  const on = counted(pathname, params.get('next'));

  useEffect(() => {
    if (!on) return;
    let here = true;
    const start = () => {
      if (analyticsAllowed()) void startMetrika(id, () => here);
    };
    start();
    window.addEventListener(CONSENT_EVENT, start);
    return () => {
      here = false;
      window.removeEventListener(CONSENT_EVENT, start);
      stopMetrika();
    };
  }, [id, on]);

  useEffect(metrikaHit, [pathname, search]);

  return null;
}
