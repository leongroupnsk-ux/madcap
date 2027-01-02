'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText } from './api';

/**
 * Список по адресу API, в котором живёт фильтр. data и error — только про нынешний адрес: пока новый фильтр грузится, нет ни того ни
 * другого. Берётся ответ только на последний запрос: опоздавший на прежний фильтр или снятый до действия не ложится поверх нового.
 * null вместо адреса — спрашивать пока нечего. body — для расчётов, которые API принимает только через POST: фильтр тогда и в нём.
 */
export function useList<T>(url: string | null, body?: unknown) {
  /** Что спрашиваем — одной строкой: по ней видно, сменился ли запрос и на него ли пришёл ответ */
  const ask = url === null ? null : JSON.stringify(body === undefined ? [url] : [url, body]);
  const [got, setGot] = useState<{ ask: string; data?: T; error?: string } | null>(null);
  /** Последний удачный ответ при любом фильтре — для чисел и подписей, которые от фильтра не зависят */
  const [last, setLast] = useState<T | null>(null);
  const asks = useRef(0);
  const current = useRef(ask);

  /** Запросить заново то, что открыто сейчас, — даже если фильтр сменили, пока выполнялось действие. Ждёт ответа: так работает «Повторить» */
  const load = useCallback(async () => {
    const turn = ++asks.current;
    const asked = current.current;
    if (asked === null) return;
    try {
      const data = await api<T>(...(JSON.parse(asked) as [string, unknown?]));
      if (turn !== asks.current) return;
      setGot({ ask: asked, data });
      setLast(data);
    } catch (e) {
      if (turn === asks.current) setGot({ ask: asked, error: errorText(e) });
    }
  }, []);
  useEffect(() => {
    current.current = ask;
    // Вернулись к фильтру, который не загрузился: прежний отказ — не ответ на новый запрос
    setGot((g) => (g?.error ? null : g));
    void load();
  }, [ask, load]);

  const now = ask !== null && got?.ask === ask ? got : null;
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
