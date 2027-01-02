'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { acceptInviteSchema } from '@aesculap/shared';
import { AuthField, CodeField } from '@/components/auth/AuthField';
import a from '@/components/auth/auth.module.css';
import { useForm } from '@/components/auth/useForm';
import { Alert, Button } from '@/components/ui';
import { api } from '@/lib/api';

export function InviteForm({ token }: { token: string }) {
  const router = useRouter();
  const { errors, formError, status, needCode, pending, submit } = useForm(acceptInviteSchema, async (data) => {
    await api('/auth/accept-invite', data);
    router.replace('/supplier');
    router.refresh();
  });
  const badLink = Boolean(errors.token) || (status === 400 && Boolean(formError));
  return (
    <form
      noValidate
      className={a.form}
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        void submit({ token, password: f.get('password'), passwordRepeat: f.get('passwordRepeat'), totp: needCode ? f.get('totp') : undefined });
      }}
    >
      {(formError || badLink) && (
        <div className={a.formAlert}>
          <Alert tone="error">
            {badLink ? (
              <>
                Ссылка недействительна или устарела. Если пароль вы уже задали, <Link href="/supplier/login">войдите</Link>, если нет — <Link href="/reset-password">запросите новую ссылку</Link>.
              </>
            ) : (
              formError
            )}
          </Alert>
        </div>
      )}
      <AuthField label="Пароль" name="password" type="password" autoComplete="new-password" placeholder="Не менее 8 символов" error={errors.password} />
      <AuthField label="Повторите пароль" name="passwordRepeat" type="password" autoComplete="new-password" error={errors.passwordRepeat} />
      {needCode && <CodeField error={errors.totp} />}
      <div className={a.actions}>
        <Button type="submit" block className={a.submit} disabled={pending}>
          {pending ? 'Сохраняем…' : 'Сохранить и войти'}
        </Button>
      </div>
    </form>
  );
}
