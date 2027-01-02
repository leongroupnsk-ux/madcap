'use client';

import { SUPPLIER_STATUS_LABEL, percentRu, vatLabel, type SupplierStatusId } from '@aesculap/shared';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { Badge } from '@/components/admin/Badge';
import s from '@/components/admin/admin.module.css';
import { Alert, Chip } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { PAYOUT_LABEL, type Counters, type PayoutStatus } from './types';

type Row = Counters & { id: string; legalName: string; inn: string; status: SupplierStatusId; payoutStatus: PayoutStatus; /** Прислал новые реквизиты, по ним ждут решения */ requisites: boolean; commissionBp: number; vatCode: number };
const FILTERS = [
  ['', 'Все'], ['attention', 'Требуют внимания'], ['active', 'Работают'], ['paused', 'Приостановлены'], ['blocked', 'Заблокированы'], ['in_review', 'Реквизиты на проверке'],
] as const;

/** Поставщики (ТЗ §8): кто работает, у кого просрочки и возвраты без ответа */
export default function AdminSuppliersPage() {
  return (
    <Suspense>
      <Suppliers />
    </Suspense>
  );
}

function Suppliers() {
  const asked = useSearchParams().get('filter');
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<string>(FILTERS.find(([v]) => v === asked)?.[0] ?? '');
  const [data, setData] = useState<{ items: Row[]; more: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(0);

  useEffect(() => {
    // Ответ на прежний запрос не должен лечь поверх нового
    let stale = false;
    const t = setTimeout(() => {
      api<{ items: Row[]; more: boolean }>(`/admin/suppliers?q=${encodeURIComponent(q)}&filter=${filter}`)
        .then((r) => !stale && (setData(r), setError(null)))
        .catch((e) => !stale && (setData(null), setError(errorText(e))));
    }, 300);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [q, filter, again]);

  return (
    <>
      <div className={s.head}>
        <div>
          <div className="eyebrow">Админка</div>
          <h1>Поставщики</h1>
        </div>
      </div>
      <div className={s.chips}>
        {FILTERS.map(([v, l]) => (
          <Chip key={v} active={filter === v} onClick={() => setFilter(v)}>
            {l}
          </Chip>
        ))}
      </div>
      <div className={s.filters}>
        <input className={s.input} style={{ flex: '1 1 300px', maxWidth: 420 }} placeholder="Название, ИНН, email или телефон" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Поиск" />
      </div>
      {error && <Alert tone="error" onRetry={() => (setError(null), setAgain((n) => n + 1))}>{error}</Alert>}
      <div className={s.tableCard}>
        <table className={s.table}>
          <thead>
            <tr>
              <th scope="col">Поставщик</th>
              <th scope="col">Статус</th>
              <th scope="col">Условия</th>
              <th scope="col">Товары</th>
              <th scope="col">Заказы</th>
            </tr>
          </thead>
          <tbody>
            {data?.items.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link href={`/admin/suppliers/${r.id}`} className={s.link}>
                    {r.legalName}
                  </Link>
                  <div className={s.muted}>ИНН {r.inn}</div>
                </td>
                <td>
                  <Badge status={r.status}>{SUPPLIER_STATUS_LABEL[r.status]}</Badge>
                  <div className={r.payoutStatus === 'active' ? s.muted : s.neg}>{PAYOUT_LABEL[r.payoutStatus]}</div>
                  {r.requisites && r.payoutStatus === 'active' && <div className={s.neg}>Меняет реквизиты: нужна проверка</div>}
                </td>
                <td>
                  {percentRu(r.commissionBp)}
                  <div className={s.muted}>НДС: {vatLabel(r.vatCode)}</div>
                </td>
                <td>
                  {r.onSale} на витрине
                  <div className={s.muted}>
                    опубликовано {r.published}
                    {r.moderation > 0 && ` · на модерации ${r.moderation}`}
                  </div>
                </td>
                <td>
                  {r.inWork} в работе
                  {r.overdue > 0 && <div className={s.neg}>просрочено {r.overdue}</div>}
                  {r.returns > 0 && <div className={s.neg}>возвраты ждут ответа: {r.returns}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data?.items.length === 0 && <p className={s.empty}>Поставщиков не найдено.</p>}
      </div>
      {data?.more && <p className={s.muted}>Показаны первые 200. Остальных найдёте по названию или ИНН.</p>}
    </>
  );
}
