import { formatRub } from '@aesculap/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import j from '@/components/shop/journal.module.css';
import { SITE_URL, pubDate, type Card } from '@/lib/catalog';
import { ARTICLE_COVER_SIZES, imgSet, type ImageSet } from '@/lib/image';
import { missingTitle, pageMissing, serverApi } from '@/lib/server-api';

type Article = { slug: string; title: string; lead: string | null; body: string; author: string; publishedAt: string; updatedAt: string; coverUrl: string | null; cover?: ImageSet | null; products: Card[] };
type P = Promise<{ slug: string }>;

const load = (slug: string) => serverApi<Article>(`/journal/articles/${encodeURIComponent(slug)}`);

export async function generateMetadata({ params }: { params: P }): Promise<Metadata> {
  const { data: a, status } = await load((await params).slug);
  if (!a) return { title: missingTitle(status, 'Статья не найдена') };
  return {
    title: a.title,
    description: a.lead ?? undefined,
    alternates: { canonical: `${SITE_URL}/journal/${a.slug}` },
    openGraph: { type: 'article', title: a.title, images: a.coverUrl ? [`${SITE_URL}${a.coverUrl}`] : undefined },
  };
}

export default async function ArticlePage({ params }: { params: P }) {
  const { data: a, status } = await load((await params).slug);
  if (!a) pageMissing(status);
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: a.title,
    description: a.lead ?? undefined,
    datePublished: a.publishedAt,
    dateModified: a.updatedAt,
    author: { '@type': 'Organization', name: a.author },
    image: a.coverUrl ? [`${SITE_URL}${a.coverUrl}`] : undefined,
  };
  return (
    <article className={j.page}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(ld).replace(/</g, '\\u003c') }} />
      <Link href="/journal" className={j.back}>
        ← Назад
      </Link>
      <div className={j.head}>
        {a.coverUrl && <img {...imgSet(a.cover, ARTICLE_COVER_SIZES, a.coverUrl)} alt="" className={j.articleCover} fetchPriority="high" />}
        <div className={j.by}>
          <span className={j.upper}>{a.author}</span> · {pubDate(a.publishedAt)}
        </div>
        <h1>{a.title}</h1>
      </div>
      <div className={j.text}>
        {a.lead && <p className={j.lead}>{a.lead}</p>}
        {/* HTML очищен на сервере по белому списку тегов (ContentService.cleanHtml) */}
        <div className={j.body} dangerouslySetInnerHTML={{ __html: a.body }} />
      </div>
      {a.products.length > 0 && (
        <section className={j.products}>
          <div className="eyebrow">Товары из статьи</div>
          <div className={j.mini}>
            {a.products.map((p) => (
              <Link key={p.id} href={`/product/${p.slug}`} className={j.miniCard}>
                {p.images[0] ? <img {...imgSet(p.photos?.[0], '56px', p.images[0])} alt="" loading="lazy" /> : <span className={j.noimg} />}
                <span>
                  <b>{p.title}</b>
                  <small>{formatRub(p.price)}</small>
                </span>
              </Link>
            ))}
          </div>
        </section>
      )}
    </article>
  );
}
