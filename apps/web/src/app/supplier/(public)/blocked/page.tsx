import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { LogoutButton } from '@/components/supplier/LogoutButton';
import { Alert } from '@/components/ui';
import { supplierAccess } from '@/lib/supplier-session';

export const metadata: Metadata = { title: 'Кабинет заблокирован', robots: { index: false } };

/**
 * Отдельная страница, а не экран внутри макета кабинета: при переходах по меню Next макет заново не строит, и поставщик,
 * которого заблокировали с открытым кабинетом, видел бы пустые разделы.
 */
export default async function SupplierBlockedPage() {
  const { blocked } = await supplierAccess();
  if (!blocked) redirect('/supplier');
  return (
    <main className="container" style={{ maxWidth: 720, padding: '64px var(--gutter)' }}>
      <div className="eyebrow">Кабинет поставщика</div>
      <h1 style={{ fontSize: 40, margin: '12px 0 16px' }}>Кабинет заблокирован</h1>
      {blocked.reason && <p style={{ overflowWrap: 'anywhere' }}>Причина: {blocked.reason}</p>}
      <p>Товары не видны покупателям, API и загрузка фида отключены.</p>
      <Alert tone="error">Напишите в поддержку, чтобы узнать, что делать дальше.</Alert>
      <div style={{ marginTop: 24 }}>
        <LogoutButton />
      </div>
    </main>
  );
}
