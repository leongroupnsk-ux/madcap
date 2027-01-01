import type { Metadata } from 'next';
import { safeNext } from '@/lib/safe-next';
import { redirect } from 'next/navigation';
import { AuthCard, RoleSwitch } from '@/components/auth/AuthCard';
import { one, type SearchParams } from '@/lib/params';
import { getSessionUser } from '@/lib/session';
import { LoginForm } from './LoginForm';

export const metadata: Metadata = { title: 'Вход', robots: { index: false } };

export default async function LoginPage({ searchParams }: { searchParams: SearchParams }) {
  const next = one((await searchParams).next);
  // Только внутренние пути — защита от открытого редиректа.
  const target = safeNext(next) ?? '/account';
  if (await getSessionUser()) redirect(target);
  return (
    <AuthCard title="С возвращением." above={<RoleSwitch />}>
      <LoginForm next={target} />
    </AuthCard>
  );
}
