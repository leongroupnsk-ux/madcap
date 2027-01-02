'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText } from './api';

/**
 * Список по адресу API, в котором живёт фильтр. data и error — только про нынешний адрес: пока новый фильтр грузится, нет ни того ни
 * другого. Берётся ответ только на последний запрос: опоздавший на прежний фильтр или снятый до действия не ложится поверх нового.
 */
export function useList<T>(url: string) {
  const [got, setGot] = useState<{ url: string; data?: T; error?: string } | null>(null);
  /** Последний удачный ответ при любом фильтре — для чисел и подписей, которые от фильтра не зависят */
  const [last, setLast] = useState<T | null>(null);
  const asks = useRef(0);
  const current = useRef(url);

  /** Запросить заново то, что открыто сейчас, — даже если фильтр сменили, пока выполнялось действие. Ждёт ответа: так работает «Повторить» */
  const load = useCallback(async () => {
    const ask = ++asks.current;
    const asked = current.current;
    try {
      const data = await api<T>(asked);
      if (ask !== asks.current) return;
      setGot({ url: asked, data });
      setLast(data);
    } catch (e) {
      if (ask === asks.current) setGot({ url: asked, error: errorText(e) });
    }
  }, []);
  useEffect(() => {
    current.current = url;
    // Вернулись к фильтру, который не загрузился: прежний отказ — не ответ на новый запрос
    setGot((g) => (g?.error ? null : g));
    void load();
  }, [url, load]);

  const now = got?.url === url ? got : null;
  return { data: now?.data, error: now?.error, last, setLast, load };
}

/** Строка поиска, когда её перестали менять: на каждую букву сервер не спрашиваем */
export function useSettled(value: string, ms = 300) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}
