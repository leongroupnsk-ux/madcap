import type { Metadata } from 'next';
import { letterToken } from '@/lib/letter-link';
import type { SearchParams } from '@/lib/params';
import { ForgotFlow, NewPasswordForm } from './ResetForms';

export const metadata: Metadata = { title: 'Восстановление пароля', robots: { index: false } };

export default async function ResetPasswordPage({ searchParams }: { searchParams: SearchParams }) {
  const token = await letterToken(searchParams);
  return token ? <NewPasswordForm token={token} /> : <ForgotFlow />;
}
