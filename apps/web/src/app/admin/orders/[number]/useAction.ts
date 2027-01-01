'use client';

import { dateTimeRu } from '@aesculap/shared';
import { useState } from 'react';
import { api, isApiError } from '@/lib/api';
import type { Order } from './types';

export const when = (d: string) => dateTimeRu(d, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export type Said = { tone: 'error' | 'success'; text: string } | null;

/** Действие без денег: сервер отвечает заказом целиком, итог показываем рядом с кнопкой, а не наверху длинной страницы */
export function useAction(number: string, onChange: (o: Order) => void) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const act = async (path: string, body: object, done: string | ((o: Order) => string), method: 'POST' | 'PUT' = 'POST') => {
    setBusy(true);
    setSaid(null);
    setErrors({});
    try {
      const o = await api<Order>(`/admin/orders/${number}${path}`, body, method);
      onChange(o);
      setSaid({ tone: 'success', text: typeof done === 'string' ? done : done(o) });
      return true;
    } catch (e) {
      setErrors((isApiError(e) && e.errors) || {});
      setSaid({ tone: 'error', text: isApiError(e) ? e.message : 'Нет связи с сервером. Обновите страницу и проверьте, что изменилось' });
      // Отказ часто значит, что заказ уже другой: посылку приняли, заявку закрыли
      await api<Order>(`/admin/orders/${number}`).then(onChange).catch(() => undefined);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setSaid(null);
    setErrors({});
  };
  return { busy, said, errors, act, reset };
}
