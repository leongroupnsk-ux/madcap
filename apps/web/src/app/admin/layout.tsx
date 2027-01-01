import type { Metadata } from 'next';
import { STAFF_ROLES, canAccess } from '@aesculap/shared';
import { NAV } from '@/lib/admin-nav';
import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import sh from '@/components/admin/shell.module.css';
import { ConfirmMailbox } from '@/components/support/ConfirmMailbox';
import { getSessionUserOrFail } from '@/lib/session';
import { AdminNav, AdminSection } from './AdminNav';

export const metadata: Metadata = { title: { default: 'Админка', template: '%s — админка' }, robots: { index: false } };

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const user = await getSessionUserOrFail();
  const h = await headers();
  if (!user) redirect(`/login?next=${encodeURIComponent(`${h.get('x-pathname') ?? '/admin'}${h.get('x-search') ?? ''}`)}`);
  if (user.role !== 'admin') redirect('/');
  if (!user.accessOpen) return <ConfirmMailbox email={user.email} />;
  // Обязательная 2FA не включена — вся админка, кроме страницы её настройки, закрыта (сервер отвечает twofa_setup_required)
  const setupOnly = Boolean(user.twofaSetupRequired);
  if (setupOnly && h.get('x-pathname') !== '/admin/security') redirect('/admin/security');
  // Сами числа у пунктов AdminNav запрашивает из браузера (GET /admin/badges)
  const items = NAV.filter((n) => !setupOnly && canAccess(user.staffRole, n.area)).map(({ href, label, badge, waiting }) => ({ href, label, badge, waiting }));
  return (
    <div className={sh.shell}>
      <AdminNav items={items} />
      <div className={sh.main}>
        {/* Шапка: текущий раздел и сотрудник (ссылка — на «Профиль и безопасность») */}
        <header className={sh.top}>
          <AdminSection items={items} />
          <Link href="/admin/security" className={sh.who} title={`${user.email} · ${STAFF_ROLES[user.staffRole ?? 'owner']}`}>
            <span className={sh.whoEmail}>{user.email}</span>
            <span className={sh.whoRole}>{STAFF_ROLES[user.staffRole ?? 'owner']}</span>
          </Link>
        </header>
        <main className={sh.content}>{children}</main>
      </div>
    </div>
  );
}
