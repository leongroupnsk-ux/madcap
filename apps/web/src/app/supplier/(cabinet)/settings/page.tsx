import type { Metadata } from 'next';
import { pageData } from '@/lib/server-api';
import { requireSupplier } from '@/lib/supplier-session';
import { Settings } from './Settings';

export const metadata: Metadata = { title: 'Настройки' };

type Member = { userId: string; email: string; role: 'owner' | 'catalog' | 'warehouse'; activated: boolean };

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ from?: string }> }) {
  const me = await requireSupplier();
  if (!me) return null;
  const members = me.role === 'owner' ? await pageData<Member[]>('/supplier/members') : [];
  return <Settings me={me} initialMembers={members} fromPayouts={(await searchParams).from === 'payouts'} />;
}
