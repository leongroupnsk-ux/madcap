import type { Metadata } from 'next';
import { letterToken } from '@/lib/letter-link';
import type { SearchParams } from '@/lib/params';
import { ForgotFlow, NewPasswordForm } from './ResetForms';

export const metadata: Metadata = { title: 'Восстановление пароля', robots: { index: false } };

export default async function ResetPasswordPage({ searchParams }: { searchParams: SearchParams }) {
  const token = await letterToken(searchParams);
  // Ссылку из письма открыли в другом браузере или больше суток назад: код остался там
  return token ? <NewPasswordForm token={token} /> : <ForgotFlow lost={Boolean((await searchParams).link)} />;
}
