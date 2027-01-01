import { formatRub, plural } from '@aesculap/shared';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CatalogView } from '@/components/shop/CatalogView';
import { catalogSeo, categoryChips, fetchCatalog, pageTitle, type CatalogList, type CategoryTree } from '@/lib/catalog';
import { pageMissing, serverApi } from '@/lib/server-api';

type SP = Promise<Record<string, string | string[] | undefined>>;
type P = Promise<{ slug: string }>;

/** Описание раздела для поисковика — из того, что в нём есть сейчас: число моделей, цена, бренды */
function about(name: string, { total, facets }: CatalogList) {
  const brands = [...facets.brands].sort((a, b) => b.count - a.count).slice(0, 3).map((b) => b.name).join(', ');
  const from = facets.price.min ? ` от ${formatRub(facets.price.min)}` : '';
  return [`${name} для медработников: ${total} ${plural(total, 'модель', 'модели', 'моделей')} в наличии${from}.`, brands && `Бренды: ${brands}.`, 'Доставка СДЭК по России.'].filter(Boolean).join(' ');
}

export async function generateMetadata({ params, searchParams }: { params: P; searchParams: SP }): Promise<Metadata> {
  const { slug } = await params;
  const sp = await searchParams;
  const { data } = await fetchCatalog({ ...sp, category: slug });
  if (!data?.category) return { title: 'Каталог' };
  const { name, empty } = data.category;
  return {
    title: pageTitle(`${name} для медработников`, data.page),
    description: empty ? `В разделе «${name}» пока нет товаров.` : about(name, data),
    ...catalogSeo(`/catalog/${slug}`, sp, data),
  };
}

/** Раздел каталога — кадр .Catalog-rope; заголовок — название раздела, а не общий: по нему раздел узнают покупатель и поисковик. */
export default async function CategoryPage({ params, searchParams }: { params: P; searchParams: SP }) {
  const { slug } = await params;
  const sp = await searchParams;
  const [res, tree] = await Promise.all([fetchCatalog({ ...sp, category: slug }), serverApi<CategoryTree>('/catalog/categories')]);
  if (!res.data) pageMissing(res.status);
  if (!res.data.category) notFound();
  const cat = res.data.category;
  return (
    <CatalogView
      data={res.data}
      basePath={`/catalog/${slug}`}
      params={sp}
      title={cat.name}
      crumbs={[{ href: '/catalog', label: 'Каталог' }, ...(cat.parent ? [{ href: `/catalog/${cat.parent.slug}`, label: cat.parent.name }] : []), { href: `/catalog/${cat.slug}`, label: cat.name }]}
      chips={categoryChips(tree.data ?? [], { slug: cat.slug, parentSlug: cat.parent?.slug })}
    />
  );
}
