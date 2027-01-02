import { ButtonLink } from '@/components/ui';
import { SupportHint } from './Support';

/** Доступ выдан, но открывает его новый пароль по ссылке из письма: так видно, что аккаунтом пользуется владелец почты. Ссылку можно запросить всегда, приглашение могло и не прийти */
export function ConfirmMailbox({ email }: { email?: string }) {
  return (
    <div className="container" style={{ maxWidth: 720, padding: '64px var(--gutter)' }}>
      <h1 style={{ fontSize: 32, margin: '0 0 16px' }}>Подтвердите почту</h1>
      <p style={{ overflowWrap: 'anywhere', margin: '0 0 24px' }}>
        Доступ откроется, когда вы зададите новый пароль по ссылке из письма. Мы отправим её на {email ?? 'почту этого аккаунта'}. Потом вернитесь на эту страницу.
      </p>
      <p style={{ margin: '0 0 24px' }}>Вход с кодом, Telegram для уведомлений и ключи API, если вы их уже подключали, понадобится подключить заново.</p>
      <ButtonLink href="/reset-password">Получить ссылку</ButtonLink>
      <SupportHint style={{ marginTop: 24 }}>Письмо не приходит? Напишите в поддержку.</SupportHint>
    </div>
  );
}
