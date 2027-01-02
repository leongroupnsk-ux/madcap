'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import s from '@/components/admin/admin.module.css';
import { LoginCode } from '@/components/auth/LoginCode';
import { Alert, Button } from '@/components/ui';
import { api, errorText } from '@/lib/api';

/** Вход сотрудника: код из приложения и выход. Обязательный код, пока он не включён, закрывает остальную админку */
export function AdminSecurity({ enabled, required, owner }: { enabled: boolean; required: boolean; owner: boolean }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  return (
    <section className={s.panel} aria-labelledby="login-code" style={{ marginTop: 12, maxWidth: 560, display: 'grid', gap: 16 }}>
      <h2 id="login-code" style={{ margin: 0 }}>
        Вход с кодом
      </h2>
      <LoginCode
        enabled={enabled}
        required={required}
        lost={
          owner
            ? 'Если телефон потеряется, код сбросит другой владелец площадки: «Сотрудники и настройки» → «Сотрудники». Другого владельца нет — это сделает администратор сервера.'
            : 'Если телефон потеряется, код сбросит владелец площадки: после этого вы войдёте с паролем и включите код заново.'
        }
      />
      {error && <Alert tone="error">{error}</Alert>}
      <Button
        variant="ghost"
        style={{ justifySelf: 'start' }}
        onClick={async () => {
          setError(null);
          try {
            await api('/auth/logout', {});
            router.replace('/login?next=/admin');
            router.refresh();
          } catch (e) {
            setError(errorText(e));
          }
        }}
      >
        Выйти
      </Button>
    </section>
  );
}
