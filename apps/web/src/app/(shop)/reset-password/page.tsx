import type { Metadata } from 'next';
import { one, type SearchParams } from '@/lib/params';
import { ForgotFlow, NewPasswordForm } from './ResetForms';

export const metadata: Metadata = { title: 'Восстановление пароля', robots: { index: false } };

export default async function ResetPasswordPage({ searchParams }: { searchParams: SearchParams }) {
  const token = one((await searchParams).token);
  return token ? <NewPasswordForm token={token} /> : <ForgotFlow />;
}
