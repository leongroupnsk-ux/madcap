'use client';

import { ORDER_STATUS_LABEL, SHIPMENT_STATUS_LABEL, formatRub, dateTimeRu } from '@aesculap/shared';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import s from '@/components/admin/admin.module.css';
import { Alert, Button, Chip } from '@/components/ui';
import { api, isApiError } from '@/lib/api';

type Row = { number: string; createdAt: string; status: string; paymentStatus: string; total: number; customer: string; email: string; shipments: { no: number; status: string; supplierId: string; supplier: string; problem: string | null }[] };
type Rec = { checked: number; ok: number; mismatches: { number: string; problem: string }[] };
const FILTERS = [['', 'Все'], ['problem', 'Требуют внимания'], ['pending_payment', 'Ждут оплаты'], ['paid', 'Оплачены'], ['cancelled', 'Отменены']] as const;

/** Заказы и платежи (ТЗ §8): поиск по номеру, email, телефону, имени и треку; сверка с ЮKassa. */
export default function AdminOrdersPage() {
  return (
    <Suspense>
      <ByStatus />
    </Suspense>
  );
}

/** Ссылка с другим фильтром — из меню или с главной — открывает список заново, даже если раздел уже открыт */
function ByStatus() {
  return <Orders key={useSearchParams().get('status')} />;
}

function Orders() {
  // С главной админки сюда ведут ссылки с готовым фильтром
  const params = useSearchParams();
  const asked = params.get('status');
  // Из карточки поставщика — только его заказы; название берём из самих заказов
  const supplier = params.get('supplier') ?? '';
  const router = useRouter();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<string>(FILTERS.find(([v]) => v === asked)?.[0] ?? '');
  const [rows, setRows] = useState<Row[]>([]);
  const [rec, setRec] = useState<Rec | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api<Row[]>(`/admin/orders?q=${encodeURIComponent(q)}&status=${status}${supplier && `&supplier=${encodeURIComponent(supplier)}`}`)
      .then(setRows)
      .catch((e) => setError(isApiError(e) ? e.message : 'Ошибка'));
  }, [q, status, supplier]);
  useEffect(() => {
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [load]);

  return (
    <>
      <div className={s.head}>
        <div>
          <div className="eyebrow">Админка</div>
          <h1>Заказы и платежи</h1>
        </div>
        <Button
          variant="outline"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              setRec(await api<Rec>('/admin/orders/reconcile'));
            } catch (e) {
              setError(isApiError(e) ? e.message : 'Ошибка');
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Сверяем…' : 'Сверка с ЮKassa за 2 дня'}
        </Button>
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {rec && (
        <Alert tone={rec.mismatches.length ? 'error' : 'success'}>
          Проверено платежей: {rec.checked}, совпадают: {rec.ok}.
          {rec.mismatches.map((m) => (
            <div key={m.number}>
              <Link href={`/admin/orders/${m.number}`}>№ {m.number}</Link> — {m.problem}
            </div>
          ))}
        </Alert>
      )}
      <div className={s.chips} style={{ marginTop: 12 }}>
        {FILTERS.map(([v, l]) => (
          <Chip key={v} active={status === v} onClick={() => setStatus(v)}>
            {l}
          </Chip>
        ))}
        {supplier && (
          <Chip active title="Показать заказы всех поставщиков" onClick={() => router.replace('/admin/orders')}>
            Поставщик: {rows.flatMap((o) => o.shipments).find((sh) => sh.supplierId === supplier)?.supplier ?? 'выбранный'} <span aria-hidden>×</span>
          </Chip>
        )}
      </div>
      <div className={s.filters}>
        <input className={s.input} style={{ flex: '1 1 300px', maxWidth: 420 }} placeholder="Номер, email, телефон, имя или трек СДЭК" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Поиск" />
      </div>
      <div className={s.tableCard}>
        <table className={s.table}>
          <thead>
            <tr>
              <th scope="col">Заказ</th>
              <th scope="col">Покупатель</th>
              <th scope="col" className={s.num}>
                Сумма
              </th>
              <th scope="col">Статус</th>
              <th scope="col">Отправления</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => (
              <tr key={o.number}>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <Link href={`/admin/orders/${o.number}`} className={s.link}>
                    № {o.number}
                  </Link>
                  <div className={s.muted}>{dateTimeRu(o.createdAt, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</div>
                </td>
                <td>
                  {o.customer}
                  <div className={s.muted}>{o.email}</div>
                </td>
                <td className={s.num}>{formatRub(o.total)}</td>
                <td>
                  <span className={`${s.badge} ${s[`b_o_${o.status}`] ?? ''}`}>{ORDER_STATUS_LABEL[o.status] ?? o.status}</span>
                </td>
                <td className={s.muted}>
                  {o.shipments.map((sh) => (
                    <div key={sh.no}>
                      {sh.no}. {sh.supplier} — {SHIPMENT_STATUS_LABEL[sh.status]}
                      {sh.problem && <div className={s.neg}>{sh.problem}</div>}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <p className={s.empty}>Заказов не найдено.</p>}
      </div>
    </>
  );
}
