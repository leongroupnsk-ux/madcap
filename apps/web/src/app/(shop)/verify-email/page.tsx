import type { Metadata } from 'next';
import { letterToken } from '@/lib/letter-link';
import type { SearchParams } from '@/lib/params';
import { VerifyEmail } from './VerifyEmail';

export const metadata: Metadata = { title: 'Подтверждение email', robots: { index: false } };

export default async function VerifyEmailPage({ searchParams }: { searchParams: SearchParams }) {
  const token = await letterToken(searchParams);
  return <VerifyEmail token={token ?? ''} />;
}
