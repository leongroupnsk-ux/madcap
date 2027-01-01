'use client';

import { RETURN_METHOD_LABEL, formatRub, sellerFault, type ReturnApproveInput, type ReturnKind, type ReturnMethod } from '@aesculap/shared';
import { useState } from 'react';
import { Alert, Button, Field, Modal } from '@/components/ui';
import a from './approve.module.css';

/** Согласие на возврат (поставщик или поддержка): как и куда покупателю отправить вещь */
export function ApproveReturn({ r, address, busy, error, onClose, onSubmit }: {
  r: { kind: ReturnKind; amount: number }; address: string; busy: boolean; error: string | null; onClose: () => void; onSubmit: (body: ReturnApproveInput) => Promise<void>;
}) {
  const [method, setMethod] = useState<ReturnMethod>('cdek');
  const [to, setTo] = useState(address);
  const [note, setNote] = useState('');
  const fault = sellerFault(r.kind);
  const mail = method === 'cdek' || method === 'post';
  return (
    <Modal eyebrow="Возврат" title="Как вернуть вещь" onClose={onClose}>
      <p className={a.lead}>
        Покупатель получит письмо с этими условиями. {fault ? 'Дорогу обратно оплачивает поставщик: брак или не та вещь — его ошибка.' : 'Дорогу обратно оплачивает покупатель.'}
      </p>
      <fieldset className={a.choice}>
        <legend>Способ</legend>
        {(Object.keys(RETURN_METHOD_LABEL) as ReturnMethod[]).map((m) => (
          <label key={m}>
            <input type="radio" name="method" value={m} checked={method === m} onChange={() => setMethod(m)} />
            <span>
              {RETURN_METHOD_LABEL[m]}
              {m === 'keep' && <small>Вещь останется у покупателя, {formatRub(r.amount)} вернутся ему сразу</small>}
            </span>
          </label>
        ))}
      </fieldset>
      <div className={a.fields}>
        {mail && <Field label="Куда отправить" value={to} onChange={(e) => setTo(e.target.value)} placeholder="Москва, Складочная 1с5, ООО «Название»" maxLength={300} />}
        {method !== 'keep' && (
          <Field
            label={method === 'pickup' ? 'Когда приедет курьер' : 'Что ещё важно знать (необязательно)'}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={method === 'pickup' ? 'Позвоним и договоримся о времени' : fault ? 'Отправьте с оплатой получателем' : 'Телефон склада для накладной'}
            maxLength={500}
          />
        )}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      <div className={a.actions}>
        <Button disabled={busy || (mail && to.trim().length < 5)} onClick={() => void onSubmit({ method, address: mail ? to : '', note: method === 'keep' ? '' : note })}>
          {method === 'keep' ? `Вернуть ${formatRub(r.amount)}` : 'Согласовать возврат'}
        </Button>
      </div>
    </Modal>
  );
}
