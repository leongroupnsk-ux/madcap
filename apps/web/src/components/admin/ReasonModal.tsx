'use client';

import { MODERATION_REASONS } from '@aesculap/shared';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import type { BatchResult } from '@/components/BatchOutcome';
import { Alert, Button, Chip, Modal } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import s from './admin.module.css';

/** Окно с причиной отказа или снятия: частые причины — кнопками, любую можно дописать */
export function ReasonModal({
  eyebrow,
  title,
  action,
  reasons = MODERATION_REASONS,
  reader = 'поставщик',
  max = 1000,
  onSubmit,
  onClose,
  children,
}: {
  eyebrow: string;
  title: string;
  action: string;
  reasons?: string[];
  reader?: string;
  max?: number;
  onSubmit: (reason: string) => Promise<void>;
  onClose: () => void;
  children?: ReactNode;
}) {
  const id = useId();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(reason.trim());
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Modal eyebrow={eyebrow} title={title} onClose={onClose}>
      <form onSubmit={send}>
        {children}
        <label htmlFor={id} className={s.muted}>
          Причина — её увидит {reader}
        </label>
        <textarea id={id} className={s.input} style={{ width: '100%', margin: '8px 0 12px' }} value={reason} maxLength={max} onChange={(e) => setReason(e.target.value)} />
        {reasons.length > 0 && (
          <div className={s.chips} role="group" aria-label="Частые причины">
            {reasons.map((text) => (
              <Chip key={text} onClick={() => setReason((was) => (was.includes(text) ? was : [was.trim().replace(/\.$/, ''), text].filter(Boolean).join('. ')))}>
                {text}
              </Chip>
            ))}
          </div>
        )}
        {error && <Alert tone="error">{error}</Alert>}
        <div className={s.actions} style={{ marginTop: 16 }}>
          <Button disabled={busy || reason.trim().length < 3}>{busy ? 'Подождите…' : action}</Button>
          <Button type="button" variant="outline" onClick={onClose}>
            Отмена
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Снять товары с витрины. До решения модератор видит, сколько отправлений с ними ещё в работе */
export function TakedownModal({ ids, title, onDone, onClose }: { ids: string[]; title: string; onDone: (result: BatchResult) => void; onClose: () => void }) {
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => {
    // Не узнали число — снять всё равно можно: о заказах поставщику напишет сервер
    api<{ count: number }>('/admin/moderation/products/open-shipments', { ids })
      .then((r) => setOpen(r.count))
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <ReasonModal eyebrow="Витрина" title={title} action="Снять с витрины" onSubmit={async (reason) => onDone(await api<BatchResult>('/admin/moderation/products/takedown', { ids, reason }))} onClose={onClose}>
      <p className={s.muted} style={{ margin: '0 0 8px' }}>
        {ids.length > 1 ? 'Товары сразу пропадут с сайта. Поставщик сможет исправить их и отправить снова.' : 'Товар сразу пропадёт с сайта. Поставщик сможет исправить его и отправить снова.'}
      </p>
      <p className={s.muted} style={{ margin: '0 0 16px' }} role="status">
        Уже оформленные заказы не отменятся, в том числе ожидающие оплаты.{open !== null && ` Отправлений в работе: ${open}.`}
      </p>
    </ReasonModal>
  );
}
