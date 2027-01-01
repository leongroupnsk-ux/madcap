import type { Metadata } from 'next';
import { one, type SearchParams } from '@/lib/params';
import { ReviewInvitesUnsubscribe } from './ReviewInvitesUnsubscribe';

export const metadata: Metadata = { title: 'Отписка от писем об отзывах', robots: { index: false } };

/**
 * Ссылка «Отписаться» из письма «Как вам покупка?». Страница вне витринной группы (shop): своя минимальная
 * обёртка — карточка с логотипом, как у отписки от рассылки.
 */
export default async function ReviewInvitesUnsubscribePage({ searchParams }: { searchParams: SearchParams }) {
  const token = one((await searchParams).token);
  return (
    <main>
      <ReviewInvitesUnsubscribe token={token ?? ''} />
    </main>
  );
}
