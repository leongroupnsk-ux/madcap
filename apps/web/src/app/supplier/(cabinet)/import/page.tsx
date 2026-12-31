import type { Metadata } from 'next';
import { serverApi } from '@/lib/server-api';
import { requireSupplier } from '@/lib/supplier-session';
import type { Dictionaries, ImportJob, Mapping } from '@/lib/types';
import { ImportScreen, type FeedState } from './ImportScreen';

export const metadata: Metadata = { title: 'Импорт товаров' };

export default async function ImportPage() {
  const me = await requireSupplier();
  if (!me) return null;
  const [jobs, feed, mappings, dict] = await Promise.all([
    serverApi<ImportJob[]>('/supplier/import'),
    serverApi<FeedState>('/supplier/import/feed'),
    serverApi<Mapping[]>('/supplier/import/mappings'),
    serverApi<Dictionaries>('/dictionaries'),
  ]);
  return <ImportScreen feedUrl={me.supplier.ymlFeedUrl} initialJobs={jobs.data ?? []} initialFeed={feed.data} owner={me.role === 'owner'} initialMappings={mappings.data ?? []} categories={dict.data?.categories ?? []} colors={dict.data?.colors ?? []} />;
}
