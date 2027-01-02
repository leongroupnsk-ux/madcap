import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { pageData, serverApi } from '@/lib/server-api';
import { getSessionUserOrFail } from '@/lib/session';
import type { Dictionaries } from '@/lib/types';
import { Profile, type OrderRow, type ProfileData } from './Profile';

export const metadata: Metadata = { title: 'Мой профиль', robots: { index: false } };

type Capsule = { count: number; total: number } | null;

export default async function AccountPage({ searchParams }: { searchParams: Promise<{ welcome?: string }> }) {
  const user = await getSessionUserOrFail();
  if (!user) redirect('/login?next=/account');
  const [{ welcome }, profile, consents, capsule, dict, orders] = await Promise.all([
    searchParams,
    pageData<ProfileData>('/me/profile'),
    pageData<Record<string, boolean>>('/me/consents'),
    serverApi<Capsule>('/me/capsule'),
    serverApi<Dictionaries>('/dictionaries'),
    pageData<OrderRow[]>('/orders'),
  ]);
  const names = (dict.data?.specialtyGroups ?? []).flatMap((g) => g.specialties).filter((s) => profile.specialtyIds.includes(s.id)).map((s) => s.name);
  return (
    <Profile
      email={user.email}
      emailVerified={user.emailVerified}
      loginCode={Boolean(user.totpEnabled) && !user.twofaRequired}
      welcome={welcome === '1'}
      profile={profile}
      specialties={names}
      consents={consents}
      capsule={capsule.data ?? null}
      orders={orders}
    />
  );
}
