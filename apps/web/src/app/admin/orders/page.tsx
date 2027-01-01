'use client';

import { ORDER_STATUS_LABEL, SHIPMENT_STATUS_LABEL, formatRub, dateTimeRu } from '@aesculap/shared';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import s from '@/components/admin/admin.module.css';
import { Alert, Button, Chip } from '@/components/ui';
import { ADMIN_MENU, api, errorText } from '@/lib/api';

type Row = { number: string; createdAt: string; status: string; paymentStatus: string; total: number; customer: string; email: string; shipments: { no: number; status: string; supplierId: string; supplier: string; problem: string | null }[] };
type Rec = { checked: number; ok: number; mismatches: { number: string; problem: string }[] };
const FILTERS = [['', 'Все'], ['problem', 'Требуют внимания'], ['pending_payment', 'Ждут оплаты'], ['paid', 'Оплачены'], ['cancelled', 'Отменены']] as const;

/** Заказы и платежи (ТЗ §8): поиск по номеру, email, телефону, имени и треку; сверка с ЮKassa. */
export default function AdminOrdersPage() {
  return (
    <Suspense>
      <Orders />
    </Suspense>
  );
}

function Orders() {
  // Фильтр живёт в адресе: сюда ведут ссылки с готовым — из меню, с главной, из писем, — и «Назад» из заказа возвращает к нему же
  const params = useSearchParams();
  const asked = params.get('status');
  const status: string = FILTERS.find(([v]) => v === asked)?.[0] ?? '';
  // Из карточки поставщика — только его заказы; название берём из самих заказов
  const supplier = params.get('supplier') ?? '';
  const router = useRouter();
  const [q, setQ] = useState('');
  const [again, setAgain] = useState(0);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [rec, setRec] = useState<Rec | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Фильтр выбрали кнопкой — поиск остаётся; пришли из меню — список целиком, как обещает счётчик, даже если адрес тот же
  useEffect(() => {
    const all = () => {
      setQ('');
      setAgain((n) => n + 1);
    };
    window.addEventListener(ADMIN_MENU, all);
    return () => window.removeEventListener(ADMIN_MENU, all);
  }, []);
  const pick = (v: string) => {
    const next = new URLSearchParams({ ...(v && { status: v }), ...(supplier && { supplier }) }).toString();
    router.replace(next ? `/admin/orders?${next}` : '/admin/orders', { scroll: false });
  };

  useEffect(() => {
    // Ответ на прежний фильтр мог задержаться: показываем только последний
    let last = true;
    const t = setTimeout(() => {
      api<Row[]>(`/admin/orders?q=${encodeURIComponent(q)}&status=${status}${supplier && `&supplier=${encodeURIComponent(supplier)}`}`)
        .then((r) => last && (setRows(r), setError(null)))
        // Прежние строки — не про этот фильтр, а «Заказов не найдено» было бы неправдой
        .catch((e) => last && (setRows(null), setError(errorText(e))));
    }, 300);
    return () => {
      last = false;
      clearTimeout(t);
    };
  }, [q, status, supplier, again]);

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
              setError(errorText(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Сверяем…' : 'Сверка с ЮKassa за 2 дня'}
        </Button>
      </div>
      {error && <Alert tone="error" onRetry={rows ? undefined : () => setAgain((n) => n + 1)}>{error}</Alert>}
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
          <Chip key={v} active={status === v} onClick={() => pick(v)}>
            {l}
          </Chip>
        ))}
        {supplier && (
          <Chip active title="Показать заказы всех поставщиков" onClick={() => router.replace(status ? `/admin/orders?status=${status}` : '/admin/orders', { scroll: false })}>
            Поставщик: {rows?.flatMap((o) => o.shipments).find((sh) => sh.supplierId === supplier)?.supplier ?? 'выбранный'} <span aria-hidden>×</span>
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
            {rows?.map((o) => (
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
        {rows?.length === 0 && <p className={s.empty}>Заказов не найдено.</p>}
      </div>
    </>
  );
}
