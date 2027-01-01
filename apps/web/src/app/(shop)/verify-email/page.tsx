import type { Metadata } from 'next';
import { one, type SearchParams } from '@/lib/params';
import { VerifyEmail } from './VerifyEmail';

export const metadata: Metadata = { title: 'Подтверждение email', robots: { index: false } };

export default async function VerifyEmailPage({ searchParams }: { searchParams: SearchParams }) {
  const token = one((await searchParams).token);
  return <VerifyEmail token={token ?? ''} />;
}
