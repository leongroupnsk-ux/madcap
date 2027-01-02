'use client';

import { totpCodeSchema, totpSetupSchema } from '@aesculap/shared';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, Field } from '@/components/ui';
import { api } from '@/lib/api';
import s from './LoginCode.module.css';
import { useForm } from './useForm';

/** Нужен один раз в жизни аккаунта — грузим, только когда дошли до него */
const QrCode = dynamic(() => import('./QrCode'), { ssr: false, loading: () => <div className={s.qrPlace} /> });

type Key = { secret: string; otpauthUrl: string };
type Step = { name: 'rest' } | { name: 'password' } | { name: 'app'; key: Key } | { name: 'off' };

/**
 * Вход с кодом из приложения: включить и выключить. Один для админки и кабинета поставщика.
 * required — роли код обязателен, выключить его нельзя. lost — что делать, если телефон потерян: у всех это разные люди.
 */
export function LoginCode({ enabled, required = false, lost }: { enabled: boolean; required?: boolean; lost: ReactNode }) {
  const router = useRouter();
  const [on, setOn] = useState(enabled);
  const [step, setStep] = useState<Step>({ name: 'rest' });
  const [said, setSaid] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // Кнопка, которую нажали, пропадает вместе с шагом: без этого клавиатура и скринридер начинали бы с начала страницы
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    if (!box.current?.contains(document.activeElement)) box.current?.focus();
  }, [step]);

  const go = (next: Step) => {
    setSaid(null);
    setStep(next);
  };
  const done = (now: boolean) => {
    setOn(now);
    setStep({ name: 'rest' });
    setSaid(now ? 'Готово: при следующем входе после пароля понадобится код из приложения. На других устройствах нужно войти заново.' : 'Вход с кодом выключен.');
    // Меню админки и другие страницы узнают о перемене от сервера
    router.refresh();
  };
  const cancel = () => go({ name: 'rest' });

  return (
    <div ref={box} tabIndex={-1} className={s.box}>
      {said && <Alert tone="success">{said}</Alert>}
      {required && !on && <Alert tone="error">Для вашей роли код входа обязателен. Пока он не включён, остальные разделы закрыты. Включить — дело минуты.</Alert>}
      {step.name === 'rest' && (
        <>
          <p>
            {on ? 'Вход с кодом включён: после пароля сайт спрашивает 6 цифр из приложения на телефоне.' : 'Вход с кодом выключен. Если включить, после пароля сайт спросит 6 цифр из приложения на телефоне: одного украденного пароля для входа не хватит.'}
            {on && required && ' Для вашей роли код обязателен, выключить его нельзя.'}
          </p>
          {!(on && required) && (
            <div className={s.actions}>
              <Button type="button" variant={on ? 'outline' : 'primary'} onClick={() => go({ name: on ? 'off' : 'password' })}>
                {on ? 'Выключить вход с кодом' : 'Включить вход с кодом'}
              </Button>
            </div>
          )}
        </>
      )}
      {step.name === 'password' && <PasswordStep onKey={(key) => go({ name: 'app', key })} onCancel={cancel} />}
      {step.name === 'app' && (
        <ol className={s.steps}>
          <li>
            <p>
              <b>1. Добавьте аккаунт в приложение.</b> Подойдёт любое приложение с кодами для входа: Яндекс Ключ, Google Authenticator, 1Password. Отсканируйте в нём этот QR-код:
            </p>
            <QrCode text={step.key.otpauthUrl} label="QR-код с ключом для приложения" />
            <a className={s.link} href={step.key.otpauthUrl}>
              Приложение на этом же телефоне — открыть в нём
            </a>
            <p className={s.muted}>Не получается отсканировать — введите ключ вручную:</p>
            <code className={s.key}>{step.key.secret.match(/.{1,4}/g)!.map((part, i) => <span key={i}>{part}</span>)}</code>
          </li>
          <li>
            <p>
              <b>2. Введите код, который показывает приложение.</b> До этого вход остаётся прежним.
            </p>
            <CodeStep path="/auth/totp/enable" button="Включить" onDone={() => done(true)} onCancel={cancel} />
          </li>
        </ol>
      )}
      {step.name === 'off' && <CodeStep path="/auth/totp/disable" button="Выключить" focus onDone={() => done(false)} onCancel={cancel} />}
      {(on || step.name === 'app') && (
        <p className={s.muted}>{lost}</p>
      )}
    </div>
  );
}

function PasswordStep({ onKey, onCancel }: { onKey: (key: Key) => void; onCancel: () => void }) {
  const { errors, formError, pending, submit } = useForm(totpSetupSchema, async (data) => onKey(await api<Key>('/auth/totp/setup', data)));
  return (
    <form
      noValidate
      className={s.form}
      onSubmit={(e) => {
        e.preventDefault();
        void submit(Object.fromEntries(new FormData(e.currentTarget)));
      }}
    >
      {formError && <Alert tone="error">{formError}</Alert>}
      <Field label="Ваш пароль" name="password" type="password" autoComplete="current-password" error={errors.password} hint="Привязать вход к телефону может только тот, кто знает пароль" autoFocus />
      <Link href="/reset-password" className={s.link}>
        Забыли пароль?
      </Link>
      <Actions pending={pending} button="Продолжить" onCancel={onCancel} />
    </form>
  );
}

function CodeStep({ path, button, focus, onDone, onCancel }: { path: string; button: string; focus?: boolean; onDone: () => void; onCancel: () => void }) {
  const { errors, formError, pending, submit } = useForm(totpCodeSchema, async (data) => {
    await api(path, data);
    onDone();
  });
  return (
    <form
      noValidate
      className={s.form}
      onSubmit={(e) => {
        e.preventDefault();
        void submit({ code: String(new FormData(e.currentTarget).get('code')).replace(/\s/g, '') });
      }}
    >
      {formError && <Alert tone="error">{formError}</Alert>}
      <Field label="Код из приложения" name="code" inputMode="numeric" autoComplete="one-time-code" placeholder="6 цифр" error={errors.code} autoFocus={focus} />
      <Actions pending={pending} button={button} onCancel={onCancel} />
    </form>
  );
}

const Actions = ({ pending, button, onCancel }: { pending: boolean; button: string; onCancel: () => void }) => (
  <div className={s.actions}>
    <Button type="submit" disabled={pending}>
      {pending ? 'Проверяем…' : button}
    </Button>
    <Button type="button" variant="outline" onClick={onCancel}>
      Отмена
    </Button>
  </div>
);
