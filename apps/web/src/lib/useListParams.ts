'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

/** Фильтры списка живут в адресе: список можно переслать, а из карточки — вернуться в то же место */
export function useListParams() {
  const router = useRouter();
  const path = usePathname();
  const params = useSearchParams();
  const [q, setQ] = useState(params.get('q') ?? '');

  /** Выбрано, но в адрес ещё не попало: переход ждёт ответа сервера */
  const asked = useRef<string | null>(null);
  useEffect(() => {
    asked.current = null;
  }, [params]);
  // Не из params: поиск срабатывает с задержкой, и фильтр, выбранный за это время или пока шёл переход, он бы сбросил
  const chosen = () => new URLSearchParams(asked.current ?? window.location.search);

  const setParam = (key: string, value: string) => {
    const next = chosen();
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    asked.current = next.toString();
    router.replace(`${path}?${next}`, { scroll: key === 'page' });
  };

  useEffect(() => {
    const t = setTimeout(() => (q !== (chosen().get('q') ?? '') ? setParam('q', q) : undefined), 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  return { params, setParam, q, setQ };
}
