import type { Metadata } from 'next';
import { letterToken } from '@/lib/letter-link';
import type { SearchParams } from '@/lib/params';
import { Unsubscribe } from './Unsubscribe';

export const metadata: Metadata = { title: 'Отписка от рассылки', robots: { index: false } };

/** Ссылка «Отписаться» из писем об акциях (ТЗ §11): отзывает согласие на рассылку. */
export default async function UnsubscribePage({ searchParams }: { searchParams: SearchParams }) {
  const token = await letterToken(searchParams);
  return <Unsubscribe token={token ?? ''} />;
}
