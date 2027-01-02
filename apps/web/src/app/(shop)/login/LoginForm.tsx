'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { loginSchema } from '@aesculap/shared';
import s from '@/components/auth/auth.module.css';
import { AuthField, CodeField } from '@/components/auth/AuthField';
import { LoginLimited } from '@/components/auth/LoginLimited';
import { useForm } from '@/components/auth/useForm';
import { Alert, Button } from '@/components/ui';
import { api } from '@/lib/api';

export function LoginForm({ next }: { next: string }) {
  const router = useRouter();
  const { errors, formError, limited, needCode, pending, submit, captcha } = useForm(loginSchema, async (data, { headers }) => {
    const res = await api<{ user: { twofaSetupRequired?: boolean } }>('/auth/login', data, undefined, headers);
    // Сотруднику, которому 2FA обязательна, сначала — её настройка
    // Якорь (#строка заявки из письма) сервер не видит, он остаётся в адресе страницы входа
    router.replace(res.user.twofaSetupRequired ? '/admin/security' : next.includes('#') ? next : next + window.location.hash);
    router.refresh();
  });
  const registerHref = next === '/account' ? '/register' : `/register?next=${encodeURIComponent(next)}`;

  return (
    <form
      className={s.form}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        void submit({ email: f.get('email'), password: f.get('password'), totp: needCode ? f.get('totp') : undefined });
      }}
    >
      {formError && (
        <Alert tone="error">
          {formError} {limited && <LoginLimited />}
        </Alert>
      )}
      <AuthField label="Email" name="email" type="email" autoComplete="email" placeholder="name@example.ru" error={errors.email} />
      <AuthField label="Пароль" name="password" type="password" autoComplete="current-password" placeholder="••••••••" error={errors.password} />
      {needCode && <CodeField error={errors.totp} />}
      {captcha}
      <Link href="/reset-password" className={s.forgot}>
        Забыли пароль?
      </Link>
      <div className={s.actions}>
        <Button type="submit" className={s.submit} disabled={pending}>
          {pending ? 'Входим…' : 'Войти'}
        </Button>
        <Link href={registerHref} className={s.link}>
          Создать аккаунт
        </Link>
      </div>
    </form>
  );
}
