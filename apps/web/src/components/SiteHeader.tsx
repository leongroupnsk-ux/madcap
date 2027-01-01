import Link from 'next/link';
import { Suspense } from 'react';
import { DEFAULT_STOREFRONT, type MenuItem } from '@aesculap/shared';
import { serverApi } from '@/lib/server-api';
import { getSessionUser } from '@/lib/session';
import { within } from '@/lib/within';
import { BRAND } from '@/lib/brand';
import { CartCount } from './CartCount';
import { FavoritesCount } from './FavoritesCount';
import { CatalogMenu, type MegaMenuData } from './CatalogMenu';
import { CartSync } from './CartSync';
import { BagIcon, HeartIcon, UserIcon } from './icons';
import { Logo } from './Logo';
import { SearchBox } from './shop/SearchBox';
import s from './site.module.css';

const API = process.env.API_INTERNAL_URL ?? 'http://localhost:4100';

/** Публичные данные без сессии — кэшируются на минуту, чтобы шапка не ходила в API на каждой странице; раскупленный раздел пропадает из меню за ту же минуту */
async function publicApi<T>(path: string): Promise<T | null> {
  const res = await within(5_000, fetch(`${API}/api${path}`, { next: { revalidate: 60 } }));
  return res?.ok ? ((await res.json().catch(() => null)) as T | null) : null;
}

type Facet = { brands: { slug: string; name: string; count: number }[]; specialties: { id: string; name: string; count: number }[] };

/** Мегаменю: дерево категорий (2 уровня) и самые наполненные бренды и специальности из фасетов каталога. */
async function megaMenu(): Promise<MegaMenuData> {
  const [cats, list] = await Promise.all([
    publicApi<MegaMenuData['categories']>('/catalog/categories'),
    publicApi<{ facets?: Facet }>('/catalog/products?perPage=1'),
  ]);
  const top = <T extends { count: number }>(xs: T[] | undefined) => [...(xs ?? [])].sort((a, b) => b.count - a.count).slice(0, 3);
  return {
    categories: (cats ?? []).map((c) => ({ name: c.name, slug: c.slug, children: (c.children ?? []).map((ch) => ({ name: ch.name, slug: ch.slug })) })),
    brands: top(list?.facets?.brands).map((b) => ({ name: b.name, href: `/catalog?brand=${encodeURIComponent(b.slug)}` })),
    specialties: top(list?.facets?.specialties).map((sp) => ({ name: sp.name, href: `/catalog?specialty=${encodeURIComponent(sp.id)}` })),
  };
}

export async function SiteHeader() {
  const [user, menu, mega] = await Promise.all([
    getSessionUser(),
    serverApi<MenuItem[]>('/catalog/menu').then((r) => r.data ?? DEFAULT_STOREFRONT.menu),
    megaMenu(),
  ]);
  return (
    <header className={s.header}>
      <CartSync userId={user?.id ?? null} />
      <div className={`container ${s.top}`}>
        <Link href="/" className={s.logo} aria-label={`${BRAND.name} — на главную`}>
          <Logo size="inherit" />
        </Link>
        {mega.categories.length > 0 ? (
          <CatalogMenu data={mega} />
        ) : (
          // API недоступен или товаров нет совсем — без меню, просто ссылка на каталог
          <Link href="/catalog" className={s.catalogBtn}>
            <img src="/design/icons/catalog.svg" alt="" width={16} height={16} /> Каталог
          </Link>
        )}
        <Suspense>
          <SearchBox />
        </Suspense>
        <nav className={s.actions} aria-label="Аккаунт">
          {user ? (
            <Link href="/account" className={`${s.navLink} ${s.iconLink}`}>
              <UserIcon className={s.navIcon} />
              <span className={s.navText}>Профиль</span>
            </Link>
          ) : (
            <Link href="/login" className={`${s.navLink} ${s.iconLink}`}>
              <UserIcon className={s.navIcon} />
              <span className={s.navText}>Войти</span>
            </Link>
          )}
          <Link href="/account/favorites" className={`${s.navLink} ${s.iconLink}`}>
            <HeartIcon className={s.navIcon} />
            <span className={s.navText}>Избранное</span>
            <FavoritesCount />
          </Link>
          <Link href="/cart" className={`${s.navLink} ${s.iconLink}`}>
            <BagIcon className={s.navIcon} />
            <span className={s.navText}>Корзина</span>
            <CartCount />
          </Link>
          <Link href={user?.hasCapsule ? '/capsule' : '/quiz/1'} className={s.cta}>
            {user?.hasCapsule ? 'Моя капсула' : 'Подобрать капсулу'}
          </Link>
        </nav>
      </div>
      <div className={s.catsBar}>
        {/* На телефоне кнопке из первого ряда нет места; вне прокрутки — чтобы её нельзя было увезти за край */}
        {user?.hasCapsule && (
          <Link href="/capsule" className={s.capsulePill}>
            Моя капсула
          </Link>
        )}
        {menu.length > 0 && (
          <nav className={`container ${s.cats}`} aria-label="Категории">
            {menu.map((c) => (
              <Link key={`${c.href}-${c.label}`} href={c.href} className={c.tone ? s[c.tone] : /^\/(journal|suppliers)/.test(c.href) ? s.accent : undefined}>
                {c.label}
              </Link>
            ))}
          </nav>
        )}
      </div>
    </header>
  );
}
