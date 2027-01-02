'use client';

import { dateTimeRu } from '@aesculap/shared/format';
import { useState, type FormEvent } from 'react';
import { Alert, Button, Field, Modal } from '@/components/ui';
import { api, errorText, isApiError } from '@/lib/api';
import { ReasonModal } from './ReasonModal';
import s from './admin.module.css';

export type Bank = { legalName: string; inn: string; bik: string; account: string };
/** Новые реквизиты, по которым ждут решения. Номера счетов приходят скрытыми */
export type PayoutRequest = Bank & { id: string; sentAt: string; author: string | null; changed: string[] };

const ROWS = [['legalName', 'Получатель'], ['inn', 'ИНН'], ['account', 'Счёт'], ['bik', 'БИК']] as const;
const REASONS = ['Счёт открыт на другую организацию или ИП', 'Банк не подтвердил реквизиты', 'Не удалось связаться с вами и подтвердить, что реквизиты прислали вы'];

/** Проверка реквизитов: что было и что прислали рядом, одобрить или отклонить. Решает только владелец площадки */
export function PayoutReview({
  supplier,
  request,
  onDone,
  onStale,
  onClose,
}: {
  supplier: { legalName: string; phone: string; accountId: string | null; details: Bank | null };
  request: PayoutRequest;
  onDone: (text: string) => void;
  /** Заявку сменили, отозвали или уже решили: её больше нет, нужны свежие данные */
  onStale: (text: string) => void;
  onClose: () => void;
}) {
  const [accountId, setAccountId] = useState(supplier.accountId ?? '');
  const [full, setFull] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const was = supplier.details;

  const ask = async <T,>(path: 'approve' | 'reject' | 'reveal', body: object) => {
    try {
      return await api<T>(`/admin/payouts/requests/${request.id}/${path}`, body);
    } catch (e) {
      if (isApiError(e) && (e.status === 409 || e.status === 404)) onStale(e.message);
      throw e;
    }
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  if (rejecting) {
    return (
      <ReasonModal
        eyebrow={supplier.legalName}
        title="Отклонить реквизиты"
        action="Отклонить"
        reasons={REASONS}
        max={500}
        onSubmit={async (reason) => {
          await ask('reject', { reason });
          onDone('Реквизиты отклонены. Письмо с причиной ушло владельцам кабинета.');
        }}
        onClose={() => setRejecting(false)}
      >
        <p className={s.muted} style={{ margin: '0 0 16px' }}>
          {was ? `Действующим останется прежний счёт ${was.account}, с товарами и заказами ничего не изменится.` : 'Поставщик сможет исправить реквизиты и отправить снова.'}
        </p>
      </ReasonModal>
    );
  }
  return (
    <Modal eyebrow={supplier.legalName} title="Проверка реквизитов" onClose={onClose}>
      <form
        noValidate
        style={{ display: 'grid', gap: 16, overflowWrap: 'anywhere' }}
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void run(async () => {
            await ask('approve', { accountId });
            onDone('Реквизиты одобрены: теперь действует новый счёт. Письмо ушло владельцам кабинета.');
          });
        }}
      >
        <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))' }}>
          <section aria-labelledby="pay-was">
            <h3 id="pay-was" style={{ margin: '0 0 8px', fontSize: 16 }}>
              Платим сейчас
            </h3>
            {was ? ROWS.map(([k, label]) => <Line key={k} label={label} value={was[k]} />) : <p className={s.muted} style={{ margin: 0 }}>Проверенного счёта нет.</p>}
          </section>
          <section aria-labelledby="pay-new">
            <h3 id="pay-new" style={{ margin: '0 0 8px', fontSize: 16 }}>
              Прислали
            </h3>
            {ROWS.map(([k, label]) => <Line key={k} label={label} value={k === 'account' && full ? full : request[k]} changed={request.changed.includes(k)} />)}
            {!full && (
              <button type="button" className={s.link} disabled={busy} onClick={() => run(async () => (setFull((await ask<{ account: string }>('reveal', {})).account), setBusy(false)))}>
                Показать счёт полностью
              </button>
            )}
          </section>
        </div>
        <p className={s.muted} style={{ margin: 0 }}>
          Заявка от {dateTimeRu(request.sentAt)}
          {request.author && `, отправлена из аккаунта ${request.author}`}. Просмотр полного счёта попадает в журнал.
        </p>
        <p style={{ margin: 0 }}>
          Перед решением позвоните поставщику по телефону, который знали до этой заявки, и попросите назвать новый счёт.
          {supplier.phone && ` В карточке сейчас ${supplier.phone}: если номер недавно сменился, звоните на прежний.`}
        </p>
        <Field
          label="ID получателя ЮKassa"
          value={accountId}
          onChange={(e) => setAccountId(e.target.value)}
          maxLength={64}
          hint={supplier.accountId ? 'Если ЮKassa оставила прежний, менять не нужно' : 'ЮKassa выдаёт его, когда проверит поставщика'}
        />
        {error && <Alert tone="error">{error}</Alert>}
        <div className={s.actions}>
          <Button type="submit" disabled={busy || accountId.trim().length < 3}>
            {busy ? 'Подождите…' : 'Одобрить'}
          </Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => setRejecting(true)}>
            Отклонить
          </Button>
        </div>
      </form>
    </Modal>
  );
}

const Line = ({ label, value, changed }: { label: string; value: string; changed?: boolean }) => (
  <p style={{ margin: '0 0 6px' }}>
    <span className={s.muted}>
      {label}
      {changed && <b className={s.neg}> · изменён</b>}
    </span>
    <br />
    {value || 'не указан'}
  </p>
);
