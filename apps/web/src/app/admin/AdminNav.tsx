'use client';

import type { StaffBadge } from '@aesculap/shared';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import s from '@/components/admin/shell.module.css';
import { ADMIN_DONE, ADMIN_MENU, api } from '@/lib/api';
import { BRAND } from '@/lib/brand';

/** Пункт меню; badge — какой счётчик рядом с названием, waiting — куда ведёт пункт, пока счётчик не пуст */
export type AdminNavItem = { href: string; label: string; badge?: StaffBadge; waiting?: string };

const SECURITY = { href: '/admin/security', label: 'Профиль и безопасность' };

/**
 * Сколько ждёт решения в разделах. Обновляем при переходах, раз в минуту, когда сотрудник вернулся на вкладку и сразу после
 * его действия в админке (ADMIN_DONE) — тогда мимо кэша сервера, иначе одобренная заявка ещё висела бы в счётчике.
 */
function useBadges(enabled: boolean) {
  const path = usePathname();
  const [counts, setCounts] = useState<Partial<Record<StaffBadge, number>>>({});
  // Решил и сразу открыл следующую карточку: новый запрос тоже должен идти мимо кэша, пока свежий ответ не получен
  const stale = useRef(false);
  useEffect(() => {
    if (!enabled) return;
    let asked = 0;
    const load = () => {
      const mine = ++asked;
      // Ответ на прежний запрос мог задержаться: нужен только последний
      api<Partial<Record<StaffBadge, number>>>(`/admin/badges${stale.current ? '?fresh=1' : ''}`)
        .then((r) => {
          if (mine !== asked) return;
          stale.current = false;
          setCounts(r);
        })
        .catch(() => undefined);
    };
    const done = () => {
      stale.current = true;
      load();
    };
    load();
    const timer = setInterval(load, 60_000);
    window.addEventListener('focus', load);
    window.addEventListener(ADMIN_DONE, done);
    return () => {
      asked = -1;
      clearInterval(timer);
      window.removeEventListener('focus', load);
      window.removeEventListener(ADMIN_DONE, done);
    };
  }, [enabled, path]);
  return counts;
}

/** Активный пункт — самый длинный подходящий адрес: /admin/orders/… — «Заказы и платежи», /admin/system/mail-templates — «Шаблоны писем» */
function useActive(items: AdminNavItem[]) {
  const path = usePathname();
  return [...items, SECURITY]
    .filter((i) => path === i.href || path.startsWith(`${i.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0];
}

/** Счётчик в пункте меню: число в пилюле, при 0 (или без данных) не показывается. Для скринридера — «ждут: N». */
export function NavBadge({ count }: { count?: number }) {
  if (!count) return null;
  return (
    <span className={s.navBadge}>
      <span aria-hidden="true">{count > 99 ? '99+' : count}</span>
      <span className="visually-hidden">, ждут: {count}</span>
    </span>
  );
}

/**
 * Меню админки слева (как у кабинета поставщика): логотип, разделы по роли сотрудника, внизу «Профиль и безопасность»
 * и «Выйти». Активный раздел отмечен aria-current="page". На узких экранах меню сворачивается под кнопку «Меню».
 */
export function AdminNav({ items }: { items: AdminNavItem[] }) {
  const path = usePathname();
  const router = useRouter();
  const active = useActive(items)?.href;
  const [open, setOpen] = useState(false);
  const counts = useBadges(items.some((i) => i.badge));
  // Перешли в другой раздел — свёрнутое меню закрывается
  useEffect(() => setOpen(false), [path]);
  // Пункт раздела, который уже открыт, адрес может и не сменить
  const picked = () => {
    setOpen(false);
    window.dispatchEvent(new Event(ADMIN_MENU));
  };
  const logout = async () => {
    await api('/auth/logout', {});
    router.replace('/login?next=/admin');
    router.refresh();
  };
  return (
    <aside className={s.side}>
      <div className={s.sideHead}>
        <div>
          <Link href="/admin" className={s.brand} aria-label={`${BRAND.name} — админка, стартовая страница`}>
            {BRAND.mark.replace(/\.$/, '')}
            <span className={s.brandDot}>.</span>
          </Link>
          <div className={s.brandSub}>Админка</div>
        </div>
        <button type="button" className={s.menuToggle} aria-expanded={open} aria-controls="admin-menu" onClick={() => setOpen((v) => !v)}>
          <span className={s.burger} aria-hidden="true" />
          Меню
        </button>
      </div>
      <div id="admin-menu" className={`${s.menu} ${open ? s.menuOpen : ''}`}>
        <nav className={s.nav} aria-label="Админка">
          {items.map((n) => (
            <Link key={n.href} href={(n.badge && counts[n.badge] && n.waiting) || n.href} onNavigate={picked} className={n.href === active ? s.active : undefined} aria-current={n.href === active ? 'page' : undefined}>
              <span>{n.label}</span>
              <NavBadge count={n.badge && counts[n.badge]} />
            </Link>
          ))}
        </nav>
        <div className={s.sideFoot}>
          <Link href={SECURITY.href} aria-current={active === SECURITY.href ? 'page' : undefined}>
            {SECURITY.label}
          </Link>
          <button type="button" className={s.logout} onClick={() => void logout()}>
            Выйти
          </button>
        </div>
      </div>
    </aside>
  );
}

/** Название текущего раздела в шапке админки (не заголовок страницы — h1 остаётся на самой странице). */
export function AdminSection({ items }: { items: AdminNavItem[] }) {
  return <div className={s.section}>{useActive(items)?.label ?? 'Админка'}</div>;
}
