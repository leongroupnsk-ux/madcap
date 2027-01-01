import Link from 'next/link';
import { Fragment } from 'react';
import { EmptyArt } from '@/components/EmptyArt';
import type { CatalogList, Chip } from '@/lib/catalog';
import { SITE_URL, toQuery } from '@/lib/catalog';
import c from './catalog.module.css';
import { FiltersPanel, LoadMore, SortSelect } from './CatalogControls';
import { ProductGrid } from './ProductCard';

type Props = {
  data: CatalogList;
  basePath: string;
  params: Record<string, string | string[] | undefined>;
  title: string;
  crumbs: { href: string; label: string }[];
  chips: Chip[];
};

const FILTER_KEYS = ['gender', 'size', 'color', 'brand', 'specialty', 'height', 'priceFrom', 'priceTo', 'sale', 'fit'];

/** Номера страниц: первая, последняя и по две вокруг текущей — длина ряда не зависит от размера каталога */
function pagerItems(page: number, pages: number): number[] {
  const near = [1, page - 2, page - 1, page, page + 1, page + 2, pages];
  return [...new Set(near)].filter((p) => p >= 1 && p <= pages).sort((a, b) => a - b);
}

/** Каталог, раздел и поиск — кадры .Catalog / .Catalog-rope макета: надзаголовок, заголовок, чипы с сортировкой, сетка. */
export function CatalogView({ data, basePath, params, title, crumbs, chips }: Props) {
  const active = FILTER_KEYS.reduce((n, k) => n + (params[k] ? (Array.isArray(params[k]) ? params[k]!.length : 1) : 0), 0);
  const pageHref = (page: number) => {
    const q = toQuery({ ...params, page: page > 1 ? String(page) : undefined });
    const s = q.toString();
    return s ? `${basePath}?${s}` : basePath;
  };
  // В разделе нет товаров совсем: фильтры и сортировка ничего не дали бы
  const bare = data.category?.empty;
  // «Распродажа» открывается из меню как раздел: фильтров покупатель не ставил, и убирать ему нечего
  const noSale = params.sale === '1' && active === 1 && !params.q;
  return (
    <div className={`container ${c.page}`}>
      {crumbs.length > 1 && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              '@context': 'https://schema.org',
              '@type': 'BreadcrumbList',
              itemListElement: crumbs.map((b, i) => ({ '@type': 'ListItem', position: i + 1, name: b.label, item: `${SITE_URL}${b.href}` })),
            }).replace(/</g, '\\u003c'),
          }}
        />
      )}
      <nav className={`eyebrow ${c.crumbs}`} aria-label="Хлебные крошки">
        {crumbs.map((b, i) => (
          <Fragment key={b.href}>
            {i > 0 && <span aria-hidden> → </span>}
            <Link href={b.href}>{b.label}</Link>
          </Fragment>
        ))}
      </nav>
      <div className={c.head}>
        <h1>{title}</h1>
        {!bare && <FiltersPanel facets={data.facets} active={active} personal={!!data.personal} />}
      </div>

      <div className={c.toolbar}>
        {chips.length > 0 && (
          <div className={c.chips}>
            {chips.map((ch) => (
              <Link key={ch.href} href={ch.href} className={`${c.chip} ${ch.active ? c.chipOn : ''}`} aria-current={ch.active ? 'page' : undefined}>
                {ch.label}
              </Link>
            ))}
          </div>
        )}
        {!bare && <SortSelect />}
      </div>

      {bare ? (
        <div className={c.empty}>
          <p>В этом разделе пока нет товаров.</p>
          <Link href="/catalog" className={c.chip}>
            Посмотреть весь каталог
          </Link>
        </div>
      ) : data.items.length === 0 ? (
        <div className={c.empty}>
          <EmptyArt name="search" />
          {data.didYouMean ? (
            <p>
              Ничего не нашли. Возможно, вы искали{' '}
              <Link href={`${basePath}?${toQuery({ ...params, q: data.didYouMean, page: undefined }).toString()}`} className={c.didYouMean}>
                «{data.didYouMean}»
              </Link>
              ?
            </p>
          ) : (
            <p>{noSale ? 'Сейчас нет товаров со скидкой.' : `Ничего не нашли. Попробуйте ${active ? 'убрать часть фильтров' : 'написать запрос иначе'}.`}</p>
          )}
          <Link href={basePath} className={c.chip}>
            {active && !noSale ? 'Сбросить фильтры' : data.category ? 'Посмотреть весь раздел' : 'Посмотреть весь каталог'}
          </Link>
        </div>
      ) : (
        <>
          <LoadMore initial={data.items} page={data.page} pages={data.pages} />
          {data.pages > 1 && (
            <nav className={c.pager} aria-label="Страницы">
              {pagerItems(data.page, data.pages).map((p, i, all) => (
                <Fragment key={p}>
                  {i > 0 && p - all[i - 1] > 1 && <span aria-hidden>…</span>}
                  {p === data.page ? (
                    <span aria-current="page">{p}</span>
                  ) : (
                    <Link href={pageHref(p)} rel={p === data.page + 1 ? 'next' : p === data.page - 1 ? 'prev' : undefined}>
                      {p}
                    </Link>
                  )}
                </Fragment>
              ))}
            </nav>
          )}
        </>
      )}
    </div>
  );
}

export { ProductGrid };
