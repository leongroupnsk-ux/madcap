import type { Metadata } from 'next';
import Link from 'next/link';
import s from '@/components/supplier/public.module.css';
import { Logo } from '@/components/Logo';
import { BRAND } from '@/lib/brand';
import { letterToken } from '@/lib/letter-link';
import type { SearchParams } from '@/lib/params';
import { InviteForm } from './InviteForm';

export const metadata: Metadata = { title: 'Доступ в кабинет поставщика', robots: { index: false } };

export default async function InvitePage({ searchParams }: { searchParams: SearchParams }) {
  const token = await letterToken(searchParams);
  return (
    <div className={s.page}>
      <div className={s.card}>
        <Link href="/" className={s.logo} aria-label={`${BRAND.name} — на главную`}>
          <Logo size={20} />
        </Link>
        {token ? (
          <>
            <h1 className={`${s.title} ${s.titleSm}`}>Задайте пароль</h1>
            <p className={s.lead}>Пароль нужен для входа в кабинет поставщика. Если у вас уже есть аккаунт на сайте, новый пароль заменит прежний.</p>
            <InviteForm token={token} />
          </>
        ) : (
          <>
            <h1 className={`${s.title} ${s.titleSm}`}>Откройте приглашение ещё раз</h1>
            <p className={s.lead}>Нажмите на ссылку в письме. Если она не срабатывает, попросите того, кто вас пригласил, прислать новую.</p>
          </>
        )}
      </div>
    </div>
  );
}
