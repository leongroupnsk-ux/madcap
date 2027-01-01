'use client';

import { ORDER_NOTE_MAX } from '@aesculap/shared';
import { useId, useState } from 'react';
import s from '@/components/admin/admin.module.css';
import { Alert, Button } from '@/components/ui';
import type { Order } from './types';
import { useAction, when } from './useAction';

type Props = { o: Order; onChange: (o: Order) => void };

/** Письма покупателю, которые всё ещё верны: можно отправить ещё раз на нынешний email */
export function Letters({ o, onChange }: Props) {
  const { busy, said, act } = useAction(o.number, onChange);
  if (!o.letters.length && !said) return null;
  return (
    <section className={s.panel}>
      <h2>Письма</h2>
      <p className={s.muted} style={{ marginTop: 0 }}>
        Покупатель не получил письмо — отправьте ещё раз. Оно уйдёт на {o.customer.recipientEmail}.
      </p>
      <ul className={s.events}>
        {o.letters.map((l) => {
          const title = `${l.title}${l.no && o.shipments.length > 1 ? `, отправление ${l.no}` : ''}`;
          return (
            <li key={l.id}>
              <span>
                {title}
                <span className={s.muted}> · {when(l.at)}</span>
              </span>
              <span>
                <button type="button" className={s.link} disabled={busy} aria-label={`Отправить ещё раз: ${title}`} onClick={() => void act(`/letters/${l.id}/resend`, {}, (x) => `Письмо поставлено в очередь на ${x.customer.recipientEmail}`)}>
                  Отправить ещё раз
                </button>
              </span>
            </li>
          );
        })}
      </ul>
      {said && (
        <div style={{ marginTop: 12 }}>
          <Alert tone={said.tone}>{said.text}</Alert>
        </div>
      )}
    </section>
  );
}

/** Заметки сотрудников о заказе: только добавляются */
export function Notes({ o, onChange }: Props) {
  const id = useId();
  const [text, setText] = useState('');
  const { busy, said, act } = useAction(o.number, onChange);
  if (!o.canNote) return null;
  return (
    <section className={s.panel}>
      <h2>Заметки</h2>
      <form
        style={{ display: 'grid', gap: 8 }}
        onSubmit={async (e) => {
          e.preventDefault();
          if (await act('/notes', { text }, 'Заметка добавлена')) setText('');
        }}
      >
        <label htmlFor={id}>Новая заметка</label>
        <textarea id={id} className={s.input} rows={3} maxLength={ORDER_NOTE_MAX} value={text} aria-describedby={`${id}-hint`} onChange={(e) => setText(e.target.value)} />
        <span id={`${id}-hint`} className={s.muted}>
          Видят только сотрудники, покупатель и поставщик — нет. Изменить или удалить заметку нельзя.
        </span>
        <div>
          <Button type="submit" variant="outline" disabled={busy || !text.trim()}>
            Добавить
          </Button>
        </div>
      </form>
      {said && (
        <div style={{ marginTop: 12 }}>
          <Alert tone={said.tone}>{said.text}</Alert>
        </div>
      )}
      {o.notes.length > 0 && (
        <ul style={{ listStyle: 'none', margin: '16px 0 0', padding: 0, display: 'grid', gap: 12 }}>
          {o.notes.map((n) => (
            <li key={n.id}>
              <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{n.text}</div>
              <div className={s.muted} style={{ overflowWrap: 'anywhere' }}>
                {n.author} · {when(n.at)}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const SHORT = 10;
/** Кто и что делал с заказом: сотрудники и поставщик */
export function Journal({ o }: { o: Order }) {
  const [all, setAll] = useState(false);
  if (!o.log.length) return null;
  return (
    <section className={s.panel}>
      <h2>Журнал действий</h2>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 12 }}>
        {o.log.slice(0, all ? undefined : SHORT).map((l) => (
          <li key={l.id} style={{ overflowWrap: 'anywhere' }}>
            <b>{l.title}</b>
            {l.no && o.shipments.length > 1 && <span className={s.muted}> · отправление {l.no}</span>}
            {l.text && <div>{l.text}</div>}
            <div className={s.muted}>
              {l.who} · {when(l.at)}
            </div>
          </li>
        ))}
      </ul>
      {!all && o.log.length > SHORT && (
        <div style={{ marginTop: 12 }}>
          <Button variant="ghost" onClick={() => setAll(true)}>
            Показать все ({o.log.length})
          </Button>
        </div>
      )}
    </section>
  );
}
