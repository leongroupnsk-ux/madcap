import { cut } from '@aesculap/shared/format';
import type { Metadata } from 'next';
import { CatalogView } from '@/components/shop/CatalogView';
import { fetchCatalog } from '@/lib/catalog';
import { one } from '@/lib/params';
import { pageMissing } from '@/lib/server-api';

type SP = Promise<Record<string, string | string[] | undefined>>;

export const metadata: Metadata = { title: 'Поиск', robots: { index: false, follow: true } };

export default async function SearchPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  // Длиннее ста знаков каталог не ищет — столько и показываем
  const q = cut(one(sp.q)?.trim() ?? '', 100);
  const res = await fetchCatalog(sp);
  if (!res.data) pageMissing(res.status);
  return (
    <CatalogView
      data={res.data}
      basePath="/search"
      params={sp}
      title={q ? `Поиск: «${q}» · ${res.data.total}` : 'Поиск'}
      crumbs={[{ href: '/catalog', label: 'Каталог' }]}
      chips={[]}
    />
  );
}
