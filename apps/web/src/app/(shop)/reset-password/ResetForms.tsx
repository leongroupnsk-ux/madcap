'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { forgotPasswordSchema, PASSWORD_MIN, resetPasswordSchema } from '@aesculap/shared';
import s from '@/components/auth/auth.module.css';
import { AuthCard } from '@/components/auth/AuthCard';
import { AuthField, CodeField } from '@/components/auth/AuthField';
import { useCaptcha } from '@/components/auth/Captcha';
import { outOfTries, useForm } from '@/components/auth/useForm';
import { Alert, Button } from '@/components/ui';
import { api, isApiError } from '@/lib/api';

/** Письма запрашивали слишком часто — может быть, и не сам человек. Ссылки из них работают, новая не нужна */
const LINKS_WORK = 'Если письмо уже пришло, откройте ссылку из него: она действует час.';

/** Шаг 1 (кадр .Auth-Forget-password-1) и шаг 2 «Проверьте почту» (.Auth-Forget-password-2). */
export function ForgotFlow({ lost }: { lost: boolean }) {
  const [sentTo, setSentTo] = useState<string | null>(null);
  const { errors, formError, limited, pending, submit, captcha } = useForm(forgotPasswordSchema, async (data, { headers }) => {
    await api('/auth/forgot-password', data, undefined, headers);
    setSentTo(data.email);
  });

  if (sentTo) return <SentCard email={sentTo} />;

  return (
    <AuthCard title="Восстановление пароля" lead={lost ? 'Откройте ссылку из письма ещё раз или введите email — пришлём новую.' : 'Введите email, указанный при регистрации.'}>
      <form
        className={s.form}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit({ email: new FormData(e.currentTarget).get('email') });
        }}
      >
        {formError && (
          <Alert tone="error">
            {formError} {limited && LINKS_WORK}
          </Alert>
        )}
        <AuthField label="Email" name="email" type="email" autoComplete="email" placeholder="name@example.ru" error={errors.email} />
        {captcha}
        <div className={`${s.actions} ${s.actionsWide}`}>
          <Button type="submit" className={s.submit} disabled={pending}>
            {pending ? 'Отправляем…' : 'Отправить ссылку'}
          </Button>
          <Link href="/login" className={s.link}>
            ← Вернуться ко входу
          </Link>
        </div>
      </form>
    </AuthCard>
  );
}

function SentCard({ email }: { email: string }) {
  const [state, setState] = useState<'idle' | 'pending' | 'sent' | 'error'>('idle');
  const [error, setError] = useState('');
  // После частых повторов сервер просит капчу — виджет появляется здесь, после решения письмо уходит само
  const captcha = useCaptcha(() => void resend());

  // Повторная отправка — тот же запрос; лимиты частоты действуют на сервере
  async function resend() {
    setState('pending');
    try {
      await api('/auth/forgot-password', { email }, undefined, captcha.take());
      setState('sent');
    } catch (e) {
      if (isApiError(e) && e.code === 'captcha_required') captcha.require();
      setError(isApiError(e) ? `${e.message}${outOfTries(e) ? ` ${LINKS_WORK}` : ''}` : 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.');
      setState('error');
    }
  }

  return (
    <AuthCard
      title="Проверьте почту"
      lead={
        <>
          Мы отправили ссылку для восстановления пароля на указанный email. Ссылка действует 1 час.
        </>
      }
    >
      <div className={s.sent}>
        {state === 'error' && <Alert tone="error">{error}</Alert>}
        {captcha.element}
        {state === 'sent' ? (
          <p className={s.status} role="status">
            Письмо отправлено повторно на {email}.
          </p>
        ) : (
          <button type="button" className={s.resend} onClick={() => void resend()} disabled={state === 'pending'}>
            {state === 'pending' ? 'Отправляем…' : 'Отправить письмо ещё раз'}
          </button>
        )}
        <Link href="/login" className={s.link}>
          ← Вернуться ко входу
        </Link>
      </div>
    </AuthCard>
  );
}

/** Новый пароль по ссылке из письма — в макете не нарисован, оформлен в стиле кадров .Auth. */
export function NewPasswordForm({ token }: { token: string }) {
  const router = useRouter();
  const { errors, formError, status, needCode, pending, submit } = useForm(resetPasswordSchema, async (data) => {
    const { role } = (await api<{ user: { role: string } }>('/auth/reset-password', data)).user;
    router.replace(role === 'admin' ? '/admin' : role === 'supplier_staff' ? '/supplier' : '/account');
    router.refresh();
  });

  return (
    <AuthCard title="Новый пароль" lead="Придумайте новый пароль для входа в личный кабинет.">
      <form
        className={s.form}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void submit({ token, password: f.get('password'), passwordRepeat: f.get('passwordRepeat'), totp: needCode ? f.get('totp') : undefined });
        }}
      >
        {(formError || errors.token) && (
          <Alert tone="error">
            {/* Новая ссылка нужна, только когда не годится эта: заблокированному или без кода она не поможет */}
            {formError ?? 'Ссылка неполная: откройте её из письма ещё раз или запросите новую.'} {(status === 400 || errors.token) && <Link href="/reset-password">Запросить ссылку</Link>}
          </Alert>
        )}
        <AuthField
          label="Новый пароль"
          name="password"
          type="password"
          autoComplete="new-password"
          placeholder={`Не менее ${PASSWORD_MIN} символов`}
          error={errors.password}
        />
        <AuthField label="Повторите пароль" name="passwordRepeat" type="password" autoComplete="new-password" placeholder="••••••••" error={errors.passwordRepeat} />
        {needCode && <CodeField error={errors.totp} />}
        <div className={`${s.actions} ${s.actionsWide}`}>
          <Button type="submit" className={s.submit} disabled={pending}>
            {pending ? 'Сохраняем…' : 'Сохранить и войти'}
          </Button>
          <Link href="/login" className={s.link}>
            ← Вернуться ко входу
          </Link>
        </div>
      </form>
    </AuthCard>
  );
}
