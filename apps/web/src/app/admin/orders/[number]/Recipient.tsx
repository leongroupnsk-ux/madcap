'use client';

import Link from 'next/link';
import { useState } from 'react';
import s from '@/components/admin/admin.module.css';
import { Alert, Button, Field, Modal } from '@/components/ui';
import type { Order } from './types';
import { useAction } from './useAction';

const ON_THE_WAY = ['handed_over', 'in_transit', 'ready_for_pickup'];
const FIELDS = { name: 'Имя и фамилия', phone: 'Телефон', email: 'Email для писем и чеков' } as const;
type Form = Record<keyof typeof FIELDS, string>;

/** Покупатель: контакты получателя и их правка, пока посылки не уехали */
export function Recipient({ o, onChange }: { o: Order; onChange: (o: Order) => void }) {
  const [form, setForm] = useState<Form | null>(null);
  const { busy, said, errors, act, reset } = useAction(o.number, onChange);
  const now: Form = { name: o.customer.name, phone: o.customer.phone, email: o.customer.recipientEmail };
  const keys = (Object.keys(FIELDS) as (keyof Form)[]).filter((k) => k === 'email' || o.canEditRecipient);
  // Только то, что сотрудник изменил: остальное мог поправить другой, пока форма была открыта
  const changed = form ? Object.fromEntries(keys.filter((k) => form[k].trim() !== now[k]).map((k) => [k, form[k]])) : {};
  const gone = o.shipments.filter((x) => ON_THE_WAY.includes(x.status)).map((x) => x.no);

  return (
    <section className={s.panel}>
      <h2>Покупатель</h2>
      <div className={s.kv}>
        <div>
          <span>Аккаунт</span>
          <b style={{ wordBreak: 'break-all' }}>{o.customer.deleted ? 'удалён' : o.customer.email}</b>
        </div>
        <div>
          <span>Получатель</span>
          <b>{o.customer.name}</b>
        </div>
        <div>
          <span>Телефон</span>
          <a href={`tel:${o.customer.phone}`}>{o.customer.phone}</a>
        </div>
        <div>
          <span>Email для чека</span>
          <span style={{ wordBreak: 'break-all' }}>{o.customer.recipientEmail}</span>
        </div>
      </div>
      {o.canEditEmail && (
        <div className={s.actions} style={{ marginTop: 12 }}>
          <Button
            variant="outline"
            onClick={() => {
              reset();
              setForm(now);
            }}
          >
            Изменить получателя
          </Button>
        </div>
      )}
      {o.premiumLeadId && (
        <p className={s.muted} style={{ marginTop: 12 }}>
          Заказ премиум-клиента ждёт оплаты.{' '}
          <Link className={s.link} href={`/admin/premium/${o.premiumLeadId}`}>
            Отправить ссылку на оплату из заявки
          </Link>
        </p>
      )}
      {!form && said && (
        <div style={{ marginTop: 12 }}>
          <Alert tone={said.tone}>{said.text}</Alert>
        </div>
      )}

      {form && (
        <Modal eyebrow={`Заказ № ${o.number}`} title="Данные получателя" onClose={() => (reset(), setForm(null))}>
          <form
            noValidate
            style={{ display: 'grid', gap: 12 }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (await act('/recipient', changed, 'Данные изменены, покупателю уйдёт письмо об этом', 'PUT')) setForm(null);
            }}
          >
            <p className={s.muted} style={{ margin: 0 }}>
              {o.canEditRecipient ? 'Если накладная СДЭК уже создана, данные изменятся и в ней.' : gone.length ? 'Посылки уже у СДЭК: имя и телефон теперь можно изменить только там.' : 'Все посылки уже отправлены, поэтому здесь меняется только email.'} О правке мы напишем покупателю на email аккаунта.
            </p>
            {o.canEditRecipient && gone.length > 0 && <p className={s.notice}>Отправление {gone.join(', ')} уже у СДЭК: там останется прежний получатель.</p>}
            {keys.map((k) => (
              <Field key={k} label={FIELDS[k]} type={k === 'email' ? 'email' : k === 'phone' ? 'tel' : 'text'} value={form[k]} error={errors[k]} maxLength={200} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
            ))}
            {said?.tone === 'error' && <Alert tone="error">{said.text}</Alert>}
            <div>
              <Button type="submit" disabled={busy || !Object.keys(changed).length}>
                {busy ? 'Сохраняем…' : 'Сохранить'}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </section>
  );
}
