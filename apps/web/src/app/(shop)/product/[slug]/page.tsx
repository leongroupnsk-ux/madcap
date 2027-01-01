import { plural } from '@aesculap/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Fragment } from 'react';
import { Gallery } from '@/components/shop/Gallery';
import { ProductBuy } from '@/components/shop/ProductBuy';
import { ProductReviews } from '@/components/shop/ProductReviews';
import p from '@/components/shop/product.module.css';
import { BRAND } from '@/lib/brand';
import { SITE_URL, type ProductDetails, type ReviewsPage } from '@/lib/catalog';
import { imgSet } from '@/lib/image';
import { missingTitle, pageMissing, serverApi } from '@/lib/server-api';
import { getSessionUser } from '@/lib/session';

type P = Promise<{ slug: string }>;
const GENDER: Record<string, string> = { female: 'Женский', male: 'Мужской', unisex: 'Унисекс' };

const load = (slug: string) => serverApi<ProductDetails>(`/catalog/products/${encodeURIComponent(slug)}`);
/** Варианты, о цене которых говорим: что в наличии, а у раскупленного товара — все */
const priced = (product: ProductDetails) => product.variants.filter((v) => product.soldOut || v.stock > 0);

export async function generateMetadata({ params }: { params: P }): Promise<Metadata> {
  const { data: product, status } = await load((await params).slug);
  if (!product) return { title: missingTitle(status, 'Товар не найден') };
  const min = Math.min(...priced(product).map((v) => v.price)) / 100;
  const image = product.media.find((m) => m.type === 'photo')?.url;
  return {
    title: `${product.title} — ${product.brand.name}`,
    description: product.soldOut
      ? `${product.title} от ${product.brand.name}: раскуплено. Оставьте почту — напишем, когда товар снова появится.`
      : `${product.title} от ${product.brand.name}: от ${min.toLocaleString('ru-RU')} ₽, ${product.fabric ?? 'медицинская ткань'}. Доставка СДЭК.`,
    alternates: { canonical: `${SITE_URL}/product/${product.slug}` },
    openGraph: { title: product.title, images: image ? [`${SITE_URL}${image}`] : undefined, type: 'website' },
  };
}

export default async function ProductPage({ params }: { params: P }) {
  const { data: product, status } = await load((await params).slug);
  if (!product) pageMissing(status);
  const [reviews, user] = await Promise.all([serverApi<ReviewsPage>(`/catalog/products/${encodeURIComponent(product.slug)}/reviews`).then((r) => r.data), getSessionUser()]);
  const summary = product.reviews;
  const path = [product.category.parent, product.category].filter((x) => x !== null);
  // У раскупленного товара свой раздел может быть пуст — ведём до ближайшего, где есть что купить
  const shown = product.soldOut ? path.slice(0, path.findIndex((x) => x.slug === product.similar?.slug) + 1) : path;
  const crumbs = [{ href: '/catalog', name: 'Каталог' }, ...shown.map((x) => ({ href: `/catalog/${x.slug}`, name: x.name }))];
  const offers = priced(product);
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Product',
        name: product.title,
        brand: { '@type': 'Brand', name: product.brand.name },
        sku: product.externalId ?? product.variants[0]?.sku,
        description: product.description ?? undefined,
        image: product.media.filter((m) => m.type === 'photo').map((m) => `${SITE_URL}${m.url}`),
        offers: {
          '@type': 'AggregateOffer',
          priceCurrency: 'RUB',
          lowPrice: Math.min(...offers.map((v) => v.price)) / 100,
          highPrice: Math.max(...offers.map((v) => v.price)) / 100,
          offerCount: offers.length,
          availability: `https://schema.org/${product.soldOut ? 'OutOfStock' : 'InStock'}`,
          seller: { '@type': 'Organization', name: product.seller.name },
        },
        // Оценка и последние отзывы — только одобренные модератором
        ...(summary && summary.count > 0
          ? {
              aggregateRating: { '@type': 'AggregateRating', ratingValue: summary.avg, reviewCount: summary.count, bestRating: 5, worstRating: 1 },
              review: (summary.latest ?? []).map((r) => ({
                '@type': 'Review',
                author: { '@type': 'Person', name: r.author },
                datePublished: r.publishedAt?.slice(0, 10),
                reviewBody: r.text,
                reviewRating: { '@type': 'Rating', ratingValue: r.rating, bestRating: 5, worstRating: 1 },
              })),
            }
          : {}),
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          ...crumbs.map((c) => ({ name: c.name, item: `${SITE_URL}${c.href}` })),
          { name: product.title, item: `${SITE_URL}/product/${product.slug}` },
        ].map((x, i) => ({ '@type': 'ListItem', position: i + 1, ...x })),
      },
    ],
  };

  // Характеристики — список «название — значение», как в макете
  const specs: [string, string][] = [
    ...(product.fabric ? [['Состав', product.fabric] as [string, string]] : []),
    ...(product.treatment ? [['Обработка', product.treatment] as [string, string]] : []),
    ...(product.washing ? [['Уход', `Стирка ${product.washing}`] as [string, string]] : []),
    ['Пол', GENDER[product.gender]],
    ...(product.specialties.length ? [['Специальности', product.specialties.join(', ')] as [string, string]] : []),
    ['Продавец', `${product.seller.name}, ИНН ${product.seller.inn}`],
  ];

  return (
    <div className={`container ${p.page}`}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }} />
      <Link href={crumbs.at(-1)!.href} className={p.back}>
        ← К каталогу
      </Link>
      <nav className={p.crumbs} aria-label="Хлебные крошки">
        {crumbs.map((c) => (
          <Fragment key={c.href}>
            <Link href={c.href}>{c.name}</Link>
            <span aria-hidden>→</span>
          </Fragment>
        ))}
        <span aria-current="page">{product.title}</span>
      </nav>

      <div className={p.layout}>
        <Gallery media={product.media} title={product.title} initialColorId={offers[0]?.color.id ?? null} />
        <ProductBuy product={product} viewer={user && user.role === 'buyer' ? { email: user.email, hasCapsule: Boolean(user.hasCapsule) } : null} />
      </div>

      <div className={p.sections}>
        <section>
          <h2>О товаре</h2>
          <p className={p.text}>{product.description}</p>
        </section>
        <section>
          <h2>Характеристики</h2>
          <dl className={p.specs}>
            {specs.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>

      {reviews && <ProductReviews product={{ id: product.id, slug: product.slug, title: product.title }} initial={reviews} signedIn={user?.role === 'buyer'} />}

      {(product.articles.length > 0 || product.collections.length > 0) && (
        <div className={`${p.sections} ${p.relatedSections}`}>
          {product.articles.length > 0 && (
            <section>
              <h2>Полезно о выборе формы</h2>
              <div className={p.related}>
                {product.articles.map((a) => (
                  <Link key={a.slug} href={`/journal/${a.slug}`} className={`${p.relCard} ${p.relArticle}`}>
                    {a.coverUrl ? <img {...imgSet(a.cover, '56px', a.coverUrl)} alt="" loading="lazy" /> : <span className={p.noimg} />}
                    <span>
                      <b>{a.title}</b>
                      {a.lead && <small>{a.lead}</small>}
                      <em>Читать статью →</em>
                    </span>
                  </Link>
                ))}
              </div>
            </section>
          )}
          {product.collections.length > 0 && (
            <section>
              <h2>В подборках</h2>
              <div className={p.related}>
                {product.collections.map((c) => (
                  <Link key={c.slug} href={`/collections/${c.slug}`} className={p.relCard}>
                    {c.coverUrl ? <img {...imgSet(c.cover, '56px', c.coverUrl)} alt="" loading="lazy" /> : <span className={p.noimg} />}
                    <span>
                      <b>{c.title}</b>
                      <small>
                        {c.count} {plural(c.count, 'товар', 'товара', 'товаров')} · {BRAND.name} <i>→</i>
                      </small>
                    </span>
                  </Link>
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
