import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/catalog';
import { ApiUnavailableError } from '@/lib/server-api';
import { within } from '@/lib/within';

type SitemapData = {
  products: { slug: string; updatedAt: string }[];
  categories: { slug: string }[];
  articles: { slug: string; updatedAt: string }[];
  collections: { slug: string; updatedAt: string }[];
};

// Собирается по запросу (в Docker при сборке API недоступен). Ответ кэширует сам API, на минуту: кэш страницы отдавал бы
// первому пришедшему поисковику вчерашнюю карту — с разделами, которые успели опустеть.
export const dynamic = 'force-dynamic';

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const api = process.env.API_INTERNAL_URL ?? 'http://localhost:4100';
  const res = await within(15_000, fetch(`${api}/api/catalog/sitemap`, { cache: 'no-store' }));
  // Ошибка, а не карта из одних постоянных страниц: поисковик оставит прежнюю и придёт позже
  if (!res?.ok) throw new ApiUnavailableError(res?.status ?? 503);
  const data = (await res.json()) as SitemapData;
  const fixed = ['', '/catalog', '/how', '/journal', '/suppliers', '/premium'].map((p) => ({ url: `${SITE_URL}${p}`, changeFrequency: 'daily' as const }));
  return [
    ...fixed,
    ...data.categories.map((c) => ({ url: `${SITE_URL}/catalog/${c.slug}`, changeFrequency: 'daily' as const })),
    ...data.products.map((p) => ({ url: `${SITE_URL}/product/${p.slug}`, lastModified: p.updatedAt })),
    ...data.articles.map((a) => ({ url: `${SITE_URL}/journal/${a.slug}`, lastModified: a.updatedAt })),
    ...data.collections.map((c) => ({ url: `${SITE_URL}/collections/${c.slug}`, lastModified: c.updatedAt })),
  ];
}
