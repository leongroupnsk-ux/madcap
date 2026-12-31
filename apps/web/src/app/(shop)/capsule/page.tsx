import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { ApiUnavailableError, serverApi } from '@/lib/server-api';
import { getSessionUserOrFail } from '@/lib/session';
import { CapsuleView, type CapsuleData } from './CapsuleView';

export const metadata: Metadata = { title: 'Моя капсула', robots: { index: false } };

export default async function CapsulePage({ searchParams }: { searchParams: Promise<{ variant?: string | string[] }> }) {
  const user = await getSessionUserOrFail();
  if (!user) redirect('/login?next=/capsule');
  const variant = Math.trunc(Number((await searchParams).variant));
  const chosen = variant >= 1 && variant <= 3;
  const res = await serverApi<CapsuleData | null>(`/me/capsule?variant=${chosen ? variant : 1}`);
  // Пустой ответ — анкета не пройдена. Сбой — не повод отправлять покупателя проходить её заново
  if (res.status !== 200) throw new ApiUnavailableError(res.status);
  if (!res.data) redirect('/quiz/1');
  return <CapsuleView key={res.data.variantNo} initial={res.data} chosen={chosen} />;
}
