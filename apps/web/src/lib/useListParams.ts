'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

/** Фильтры списка живут в адресе: список можно переслать, а из карточки — вернуться в то же место */
export function useListParams() {
  const router = useRouter();
  const path = usePathname();
  const params = useSearchParams();
  const [q, setQ] = useState(params.get('q') ?? '');

  const setParam = (key: string, value: string) => {
    // Из адреса, а не из params: поиск срабатывает с задержкой, и фильтр, выбранный за это время, он бы сбросил
    const next = new URLSearchParams(window.location.search);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    router.replace(`${path}?${next}`, { scroll: key === 'page' });
  };

  useEffect(() => {
    const t = setTimeout(() => (q !== (params.get('q') ?? '') ? setParam('q', q) : undefined), 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  return { params, setParam, q, setQ };
}
