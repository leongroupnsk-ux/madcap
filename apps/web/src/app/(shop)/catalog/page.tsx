import type { Metadata } from 'next';
import { CatalogView } from '@/components/shop/CatalogView';
import { CATALOG_TITLE, catalogSeo, categoryChips, fetchCatalog, pageTitle, type CategoryTree, type Facets } from '@/lib/catalog';
import { pageMissing, serverApi } from '@/lib/server-api';

type Params = Record<string, string | string[] | undefined>;
type SP = Promise<Params>;

/** Бренд, специальность и распродажа открываются из меню как разделы — и называются по фильтру. null — каталог целиком */
function filterTitle(sp: Params, facets: Facets): string | null {
  const names = [facets.brands.find((b) => b.slug === sp.brand)?.name, facets.specialties.find((x) => x.id === sp.specialty)?.name].filter(Boolean).join(' · ');
  const sale = sp.sale === '1';
  if (!names) return sale ? 'Распродажа' : null;
  return `${sale ? 'Распродажа' : 'Каталог'}: ${names}`;
}

export async function generateMetadata({ searchParams }: { searchParams: SP }): Promise<Metadata> {
  const sp = await searchParams;
  const { data } = await fetchCatalog(sp);
  return {
    title: pageTitle((data && filterTitle(sp, data.facets)) ?? 'Каталог медицинской одежды', data?.page ?? 1),
    description: 'Скраб-костюмы, халаты, топы, брюки, медицинская обувь и шапочки от проверенных поставщиков.',
    ...catalogSeo('/catalog', sp, data),
  };
}

/** Каталог — кадр .Catalog макета. */
export default async function CatalogPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const [res, tree] = await Promise.all([fetchCatalog(sp), serverApi<CategoryTree>('/catalog/categories')]);
  if (!res.data) pageMissing(res.status);
  return (
    <CatalogView
      data={res.data}
      basePath="/catalog"
      params={sp}
      title={filterTitle(sp, res.data.facets) ?? CATALOG_TITLE}
      crumbs={[{ href: '/catalog', label: 'Каталог' }]}
      chips={categoryChips(tree.data ?? [])}
    />
  );
}
