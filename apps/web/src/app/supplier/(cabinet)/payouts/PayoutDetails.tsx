'use client';

import { dateTimeRu, payoutRequestSchema } from '@aesculap/shared';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import s from '@/components/supplier/cabinet.module.css';
import { Alert, Button, ButtonLink, Field, Modal } from '@/components/ui';
import { api, errorText, isApiError } from '@/lib/api';

type Bank = { legalName: string; inn: string; account: string; bik: string };
export type PayoutState = {
  payoutStatus: 'not_connected' | 'in_review' | 'active';
  /** Проверенный счёт: на него и платим. Номера счетов приходят уже скрытыми */
  details: Bank | null;
  /** Новые реквизиты ждут проверки */
  request: (Bank & { id: string; sentAt: string; author: string | null }) | null;
  rejected: { account: string; at: string; reason: string } | null;
  /** У вошедшего включён вход с кодом */
  codeOn: boolean;
};
type Props<T> = { data: T; onChange: (next: T) => void };

const line = (b: Bank) => `${b.legalName} · ИНН ${b.inn} · р/с ${b.account} · БИК ${b.bik}`;

/** Что сейчас с реквизитами — над всем остальным: на какой счёт платим и что с новым */
export function PayoutNotice<T extends PayoutState>({ data, onChange, reload }: Props<T> & { reload: () => Promise<unknown> }) {
  const router = useRouter();
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { request, rejected, details } = data;
  const now = data.payoutStatus !== 'active' ? 'Пока выплаты не подключены, товары не публикуются.' : details ? `Платим на прежний счёт ${details.account}, с товарами и заказами ничего не меняется.` : 'С выплатами, товарами и заказами ничего не меняется.';

  const withdraw = async () => {
    setBusy(true);
    setError(null);
    try {
      onChange(await api<T>(`/supplier/payouts/requests/${request!.id}/withdraw`, {}));
      // Состояние выплат видно и в шапке кабинета
      router.refresh();
    } catch (e) {
      setError(errorText(e));
      // Заявку успели проверить или сменить — показываем, что с ней теперь
      if (isApiError(e) && e.status === 409) await reload();
    }
    setBusy(false);
    setAsk(false);
  };

  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      {request ? (
        <div className={s.notice} style={{ overflowWrap: 'anywhere' }}>
          <b>Новые реквизиты на проверке: счёт {request.account}.</b> {now}
          <p className={s.noticeHint}>
            Отправлены {dateTimeRu(request.sentAt)}
            {request.author && ` из аккаунта ${request.author}`}. Если это сделали не вы, отзовите заявку и смените пароль.
          </p>
          <button type="button" className={s.textBtn} onClick={() => (setError(null), setAsk(true))}>
            Отозвать заявку
          </button>
        </div>
      ) : (
        data.payoutStatus !== 'active' && <div className={s.notice}>Выплаты не подключены: {rejected ? 'исправьте' : 'заполните'} реквизиты получателя внизу страницы. {now}</div>
      )}
      {ask && request && (
        <Modal eyebrow="Выплаты" title="Отозвать заявку?" onClose={() => setAsk(false)}>
          <p style={{ margin: 0 }}>
            Счёт {request.account} проверять не будем. {details ? `Выплаты останутся на счёте ${details.account}.` : 'Реквизиты можно будет отправить снова.'}
          </p>
          <div className={s.actions} style={{ marginTop: 20 }}>
            <Button disabled={busy} onClick={withdraw}>
              {busy ? 'Отзываем…' : 'Отозвать'}
            </Button>
            <Button variant="outline" onClick={() => setAsk(false)}>
              Оставить
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}

const EMPTY = { legalName: '', inn: '', account: '', bik: '', password: '', code: '' };

/** Реквизиты получателя: новые уходят на проверку вместе с паролем и кодом */
export function PayoutDetails<T extends PayoutState>({ data, onChange }: Props<T>) {
  const router = useRouter();
  const [edit, setEdit] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const { details, request, rejected } = data;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setErrors({});
    const r = payoutRequestSchema.safeParse(form);
    if (!r.success) return setErrors(Object.fromEntries(r.error.issues.map((i) => [String(i.path[0]), i.message])));
    setBusy(true);
    try {
      onChange(await api<T>('/supplier/payouts/details', r.data, 'PUT'));
      setEdit(false);
      setForm(EMPTY);
      setSent(true);
      // Состояние выплат видно и в шапке кабинета
      router.refresh();
    } catch (err) {
      const fail = isApiError(err) ? err : null;
      // Код выключили, пока страница была открыта: окно покажет, где его включить
      if (fail?.code === 'twofa_needed') onChange({ ...data, codeOn: false });
      else {
        // Код подходит один раз, и сервер мог его уже принять, даже если отказал потом: в поле нужен новый
        if (!fail?.errors) setForm((f) => ({ ...f, code: '' }));
        setErrors(fail?.errors ?? {});
        setError(fail?.errors ? null : errorText(err));
      }
    }
    setBusy(false);
  };
  const field = (name: keyof typeof EMPTY) => ({ name, value: form[name], error: errors[name], onChange: (e: { target: { value: string } }) => setForm((f) => ({ ...f, [name]: e.target.value })) });

  return (
    <section className={s.cashCard} style={{ marginTop: 24 }}>
      <span className={s.cashTitle}>Реквизиты получателя</span>
      <span className={s.cashLabel}>{details ? line(details) : request ? 'Действующего счёта пока нет.' : 'Реквизиты ещё не указаны.'}</span>
      {request && <span className={s.cashLabel}>На проверке: {line(request)}</span>}
      {rejected && (
        <span className={s.cashLabel}>
          Новый счёт {rejected.account} не приняли {dateTimeRu(rejected.at)}. Причина: {rejected.reason}
        </span>
      )}
      {/* Окно закрыли, не дождавшись ответа */}
      {error && !edit && <Alert tone="error">{error}</Alert>}
      {sent && request && <Alert tone="success">Реквизиты отправлены на проверку. О решении напишем на почту владельцам кабинета.</Alert>}
      <button
        type="button"
        className={s.textBtn}
        style={{ justifySelf: 'start' }}
        onClick={() => {
          const from = details ?? request;
          setForm({ ...EMPTY, legalName: from?.legalName ?? '', inn: from?.inn ?? '', bik: from?.bik ?? '' });
          setErrors({});
          setError(null);
          setSent(false);
          setEdit(true);
        }}
      >
        {details || request ? 'Изменить →' : 'Заполнить →'}
      </button>

      {edit && (
        <Modal eyebrow="Выплаты" title="Реквизиты получателя" onClose={() => setEdit(false)}>
          {data.codeOn ? (
            <form noValidate onSubmit={save} style={{ display: 'grid', gap: 12 }}>
              <p className={s.muted} style={{ margin: 0 }}>
                {data.payoutStatus === 'active'
                  ? 'Сначала мы проверим новые реквизиты. До этого платим на прежний счёт, с товарами и заказами ничего не меняется.'
                  : 'Сначала мы проверим реквизиты. После этого начнутся выплаты, и товары смогут появиться на витрине.'}
                {request && ' Эта заявка сменит прежнюю, которая сейчас на проверке.'}
              </p>
              <Field label="Юрлицо" {...field('legalName')} />
              <Field label="ИНН" inputMode="numeric" {...field('inn')} />
              <Field label="Расчётный счёт" inputMode="numeric" placeholder="20 цифр" {...field('account')} />
              <Field label="БИК" inputMode="numeric" {...field('bik')} />
              <p className={s.muted} style={{ margin: '8px 0 0' }}>
                Подтвердите, что это вы: пароль от кабинета и код из приложения на телефоне.
              </p>
              <Field label="Пароль" type="password" autoComplete="current-password" {...field('password')} />
              <Field label="Код из приложения" inputMode="numeric" autoComplete="one-time-code" placeholder="6 цифр" {...field('code')} />
              {error && <Alert tone="error">{error}</Alert>}
              <div>
                <Button disabled={busy}>{busy ? 'Отправляем…' : 'Отправить на проверку'}</Button>
              </div>
            </form>
          ) : (
            <>
              <p style={{ margin: '0 0 20px' }}>
                От реквизитов зависит, куда уйдут деньги, поэтому их отправляют с паролем и кодом из приложения на телефоне. Вход с кодом у вас пока выключен. Включите его в настройках и вернитесь сюда.
              </p>
              <ButtonLink href="/supplier/settings?from=payouts">Включить вход с кодом</ButtonLink>
            </>
          )}
        </Modal>
      )}
    </section>
  );
}
