import { dateRu } from '@aesculap/shared/format';
import type { Metadata } from 'next';
import 'server-only';
import type { ImageSet } from './image';
import { serverApi } from './server-api';

export type Card = {
  id: string; slug: string; title: string; brand: string; images: (string | null)[];
  /** Те же фото набором размеров для srcset */
  photos?: ImageSet[]; price: number; oldPrice: number | null;
  sale: boolean; color: string; sizes: string; heightRange: string | null; fits?: boolean; promo?: string | null;
  /** Средняя оценка и число одобренных отзывов; null — отзывов нет */
  rating?: { avg: number; count: number } | null;
};

export type Facets = {
  genders: { value: 'female' | 'male' | 'unisex'; count: number }[];
  sizes: { value: string; count: number }[];
  heights: { value: string; count: number }[];
  colors: { id: string; name: string; hex: string; count: number }[];
  brands: { slug: string; name: string; count: number }[];
  specialties: { id: string; name: string; count: number }[];
  price: { min: number; max: number };
};

export type CatalogList = {
  /** empty — в разделе нет ни одного товара, а не «ничего не подошло под фильтры» */
  category: { name: string; slug: string; empty: boolean; parent: { name: string; slug: string } | null; children: { name: string; slug: string }[] } | null;
  total: number; page: number; pages: number; perPage: number; items: Card[]; facets: Facets;
  /** У покупателя есть профиль для «Подходит вам» */
  personal?: boolean;
  /** «Возможно, вы искали…» — исправленный запрос, только при пустой выдаче поиска */
  didYouMean?: string | null;
};

/** Заголовок каталога из макета; перенос строки — как в кадре .Catalog */
export const CATALOG_TITLE = 'Медицинская одежда\nбез случайных вещей.';

export type CategoryTree = { name: string; slug: string; children: { name: string; slug: string }[] }[];
export type Chip = { href: string; label: string; active: boolean };

/**
 * Чипы категорий (кадры .Catalog и .Catalog-rope): «Все» и разделы каталога одной строкой;
 * у открытого раздела сразу за ним идут его подразделы, выбранный чип — тёмный.
 */
export function categoryChips(tree: CategoryTree, current?: { slug: string; parentSlug?: string | null }): Chip[] {
  const chips: Chip[] = [{ href: '/catalog', label: 'Все', active: !current }];
  for (const c of tree) {
    chips.push({ href: `/catalog/${c.slug}`, label: c.name, active: current?.slug === c.slug });
    if (current && (current.slug === c.slug || current.parentSlug === c.slug))
      for (const ch of c.children) chips.push({ href: `/catalog/${ch.slug}`, label: ch.name, active: current.slug === ch.slug });
  }
  return chips;
}

/** Сводка одобренных отзывов товара (кэш каталога) */
export type ReviewSummary = {
  count: number; avg: number | null; distribution: { stars: number; count: number }[];
  fit: Record<'small' | 'true_to_size' | 'large', number>; fitMost: 'small' | 'true_to_size' | 'large' | null;
  latest?: { author: string; rating: number; text: string; publishedAt: string }[];
};

export type ReviewItem = {
  id: string; author: string; rating: number; fit: 'small' | 'true_to_size' | 'large'; text: string; publishedAt: string;
  photos: { url: string; image: ImageSet | null }[]; reply: { text: string; at: string; seller: string } | null;
};

export type ReviewsPage = { summary: ReviewSummary; page: number; pages: number; items: ReviewItem[] };

export type ProductDetails = {
  fits?: boolean;
  /** Раскуплен: ни одного варианта в наличии, можно только подписаться на поступление */
  soldOut: boolean;
  reviews?: ReviewSummary;
  recommended?: { size: string | null; heightRange: string | null; heightCm: number | null } | null;
  id: string; slug: string; title: string; brand: { name: string; slug: string };
  sizeChart: { clothes: { columns: string[]; rows: string[][] }; shoes: { columns: string[]; rows: string[][] } };
  category: { name: string; slug: string; slot: string | null; parent: { name: string; slug: string } | null };
  gender: string; fabric: string | null; treatment: string | null; washing: string | null; description: string | null; externalId: string | null;
  specialties: string[];
  promo?: { name: string; badge: string; endsAt: string } | null;
  seller: { name: string; inn: string; city: string | null; shipDays: number };
  media: { id: string; type: 'photo' | 'video'; colorId: string | null; url: string; thumbUrl: string | null; posterUrl: string | null; image?: ImageSet | null; thumb?: ImageSet | null }[];
  variants: { id: string; sku: string; size: string; heightRange: string | null; /** Как размер пишет производитель, если иначе */ supplierSize?: string | null; color: { id: string; name: string; hex: string }; price: number; oldPrice: number | null; stock: number }[];
  articles: { slug: string; title: string; lead: string | null; coverUrl: string | null; cover?: ImageSet | null }[];
  collections: { slug: string; title: string; coverUrl: string | null; cover?: ImageSet | null; count: number }[];
};

export type JournalItem = { kind: 'article' | 'collection'; slug: string; title: string; lead: string | null; author: string; publishedAt: string; coverUrl: string | null; cover?: ImageSet | null; count: number };

export function toQuery(params: Record<string, string | string[] | undefined>) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') continue;
    (Array.isArray(v) ? v : [v]).forEach((x) => q.append(k, x));
  }
  return q;
}

/** Параметры, которые понимает каталог: метки рекламы и прочее из адреса страницы в API не передаются */
const CATALOG_PARAMS = ['category', 'q', 'gender', 'size', 'color', 'brand', 'specialty', 'height', 'priceFrom', 'priceTo', 'sale', 'fit', 'sort', 'page', 'perPage'];

export async function fetchCatalog(params: Record<string, string | string[] | undefined>) {
  return serverApi<CatalogList>(`/catalog/products?${toQuery(Object.fromEntries(CATALOG_PARAMS.map((k) => [k, params[k]])))}`);
}

/** Абсолютный адрес сайта для canonical, sitemap и разметки. */
export const SITE_URL = process.env.SITE_URL ?? 'http://localhost:4000';

/** Что меняет состав выдачи. Метки рекламы (utm_*, yclid, gclid) и номер страницы сюда не входят */
const FILTER_PARAMS = CATALOG_PARAMS.filter((k) => k !== 'page');

/**
 * Каталог и разделы для поисковика (ТЗ §11): комбинации фильтров и пустые разделы не индексируем.
 * Страницы списка канонические сами себе: на второй другие товары, чем на первой, и со ссылкой на первую поисковик мог бы их не обойти.
 */
export function catalogSeo(path: string, params: Record<string, string | string[] | undefined>, data: CatalogList | null): Pick<Metadata, 'alternates' | 'robots'> {
  const filtered = FILTER_PARAMS.some((k) => params[k]?.length);
  const page = !filtered && data && data.page > 1 ? `?page=${data.page}` : '';
  return {
    alternates: { canonical: `${SITE_URL}${path}${page}` },
    robots: filtered || data?.category?.empty ? { index: false, follow: true } : undefined,
  };
}

/** У второй и следующих страниц списка свой заголовок вкладки: одинаковые поисковики считают повтором */
export const pageTitle = (title: string, page: number) => (page > 1 ? `${title} — страница ${page}` : title);

/** Дата публикации материала журнала: «25 августа 2026» (без «г.», как в макете). */
export const pubDate = (d: string) => dateRu(d, { day: 'numeric', month: 'long', year: 'numeric' }).replace(/\s*г\.$/, '');
