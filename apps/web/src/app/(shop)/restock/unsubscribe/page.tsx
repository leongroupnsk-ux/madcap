import type { Metadata } from 'next';
import { letterToken } from '@/lib/letter-link';
import type { SearchParams } from '@/lib/params';
import { RestockUnsubscribe } from './RestockUnsubscribe';

export const metadata: Metadata = { title: 'Отписка от уведомлений о поступлении', robots: { index: false } };

/** Ссылка «Отписаться» из писем «Сообщить о поступлении»: закрывает все подписки этого email. */
export default async function RestockUnsubscribePage({ searchParams }: { searchParams: SearchParams }) {
  const token = await letterToken(searchParams);
  return <RestockUnsubscribe token={token ?? ''} />;
}
