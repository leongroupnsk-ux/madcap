'use client';

import type { StaffEvent } from '@aesculap/shared';
import { useEffect, useRef, useState } from 'react';
import s from '@/components/admin/admin.module.css';
import { Alert, Checkbox } from '@/components/ui';
import { api, errorText } from '@/lib/api';

type Settings = { email: string; events: { id: StaffEvent; label: string }[]; mutedEvents: StaffEvent[] };
const PATH = '/admin/notifications/settings';

/** Какие письма о новом в своих разделах получает сотрудник. Сохраняется сразу, как в кабинете поставщика */
export function StaffNotifications() {
  const [st, setSt] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // Отметили две галочки подряд — сохраняем по очереди, иначе первый запрос мог бы прийти вторым
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const load = () => api<Settings>(PATH).then(setSt);
  const first = () => load().then(() => setError(null), () => setError('Не удалось загрузить настройки уведомлений'));
  useEffect(() => void first(), []);

  const toggle = (id: StaffEvent, on: boolean) => {
    const mutedEvents = on ? st!.mutedEvents.filter((x) => x !== id) : [...st!.mutedEvents, id];
    setSt({ ...st!, mutedEvents });
    setError(null);
    setSaved(false);
    queue.current = queue.current.then(() =>
      api(PATH, { mutedEvents }, 'PUT').then(
        () => setSaved(true),
        async (e) => {
          setError(`Не сохранилось: ${errorText(e)}`);
          await load().catch(() => undefined);
        },
      ),
    );
  };

  return (
    <section id="notifications" aria-labelledby="notifications-title" className={s.panel} style={{ marginTop: 12, maxWidth: 560, display: 'grid', gap: 12 }}>
      <h2 id="notifications-title" style={{ margin: 0 }}>
        Уведомления
      </h2>
      {error && <Alert tone="error" onRetry={st ? undefined : first}>{error}</Alert>}
      {st && (
        <>
          <p className={s.muted} style={{ margin: 0, overflowWrap: 'anywhere' }}>
            Отмеченные сигналы приходят письмом на {st.email}. Выключенные не приходят, но счётчики в меню остаются.
          </p>
          {st.events.map((e) => (
            <Checkbox key={e.id} checked={!st.mutedEvents.includes(e.id)} onChange={(ev) => toggle(e.id, ev.target.checked)}>
              {e.label}
            </Checkbox>
          ))}
          <p className={s.muted} style={{ margin: 0 }} role="status">
            {saved && !error ? 'Сохранено' : ''}
          </p>
        </>
      )}
    </section>
  );
}
