import type { Metadata } from 'next';
import { one, type SearchParams } from '@/lib/params';
import { Unsubscribe } from './Unsubscribe';

export const metadata: Metadata = { title: 'Отписка от рассылки', robots: { index: false } };

/** Ссылка «Отписаться» из писем об акциях (ТЗ §11): отзывает согласие на рассылку. */
export default async function UnsubscribePage({ searchParams }: { searchParams: SearchParams }) {
  const token = one((await searchParams).token);
  return <Unsubscribe token={token ?? ''} />;
}
