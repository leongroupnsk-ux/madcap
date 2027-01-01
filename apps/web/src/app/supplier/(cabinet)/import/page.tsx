import type { Metadata } from 'next';
import { pageData } from '@/lib/server-api';
import { requireSupplier } from '@/lib/supplier-session';
import type { Dictionaries, ImportJob, Mapping } from '@/lib/types';
import { ImportScreen, type FeedState } from './ImportScreen';

export const metadata: Metadata = { title: 'Импорт товаров' };

export default async function ImportPage() {
  const me = await requireSupplier();
  if (!me) return null;
  const [jobs, feed, mappings, dict] = await Promise.all([
    pageData<ImportJob[]>('/supplier/import'),
    pageData<FeedState>('/supplier/import/feed'),
    pageData<Mapping[]>('/supplier/import/mappings'),
    pageData<Dictionaries>('/dictionaries'),
  ]);
  return <ImportScreen feedUrl={me.supplier.ymlFeedUrl} initialJobs={jobs} initialFeed={feed} owner={me.role === 'owner'} initialMappings={mappings} categories={dict.categories} colors={dict.colors} />;
}
