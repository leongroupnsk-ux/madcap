'use client';

import { SUPPLIER_STATUS_LABEL, canAccess, dateTimeRu, type SupplierStatusId } from '@aesculap/shared';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { PayoutReview, type Bank, type PayoutRequest } from '@/components/admin/PayoutReview';
import s from '@/components/admin/admin.module.css';
import { Alert, Button } from '@/components/ui';
import { api, errorText, isApiError } from '@/lib/api';
import type { SessionUser } from '@/lib/session';
import { Registry } from './Registry';

type Row = {
  id: string; legalName: string; inn: string; status: SupplierStatusId; phone: string; payoutStatus: 'not_connected' | 'in_review' | 'active'; accountId: string | null;
  details: Bank | null; request: PayoutRequest | null;
};
const STATUS = { active: 'Активен', in_review: 'На проверке', not_connected: 'Не подключён' } as const;

/** Проверка реквизитов и подключение выплат: вместе с решением владелец площадки вносит ID получателя ЮKassa (ТЗ §7.8, §8). */
export default function AdminPayoutsPage() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [ids, setIds] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<Row | null>(null);
  const [done, setDone] = useState<string | null>(null);
  /** Решение меняет и счета в реестрах: блок ниже загружаем заново */
  const [decided, setDecided] = useState(0);
  const load = () => api<Row[]>('/admin/payouts').then((r) => (setRows(r), setError(null))).catch((e) => setError(errorText(e)));
  // ID получателя — куда уходят деньги поставщика: вносит его только владелец площадки
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    void load();
    api<{ user: SessionUser }>('/auth/me').then(({ user }) => setOwner(canAccess(user.staffRole, 'supplierTerms'))).catch(() => undefined);
  }, []);

  return (
    <>
      <div className={s.head}>
        <div>
          <div className="eyebrow">Админка</div>
          <h1>Выплаты поставщиков</h1>
        </div>
      </div>
      <p className={s.muted} style={{ marginBottom: 16 }}>
        Поставщик присылает реквизиты из кабинета. Владелец площадки сверяет их, проверяет поставщика в ЮKassa и вносит ID получателя (account_id): выплаты включатся, и товары появятся на витрине, если поставщик не приостановлен и не заблокирован. Тому, кто меняет реквизиты, до решения платим на прежний счёт.
      </p>
      {done && <Alert tone="success">{done}</Alert>}
      {error && <Alert tone="error" onRetry={rows ? undefined : load}>{error}</Alert>}
      <div className={s.tableCard}>
        <table className={s.table}>
          <thead>
            <tr>
              <th scope="col">Поставщик</th>
              <th scope="col">Реквизиты</th>
              <th scope="col">Статус</th>
              <th scope="col">ID получателя ЮKassa</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link href={`/admin/suppliers/${r.id}`} className={s.link}>
                    {r.legalName}
                  </Link>
                  <div className={s.muted}>ИНН {r.inn}</div>
                  {r.status !== 'active' && <span className={`${s.badge} ${s[`b_${r.status}`] ?? ''}`}>{SUPPLIER_STATUS_LABEL[r.status]}</span>}
                </td>
                <td className={s.muted}>
                  {r.details ? (
                    <>
                      {r.details.legalName}, ИНН {r.details.inn}
                      <br />
                      р/с {r.details.account} · БИК {r.details.bik}
                    </>
                  ) : r.request ? (
                    'проверенных нет'
                  ) : (
                    'не заполнены'
                  )}
                  {r.request && (
                    <div style={{ marginTop: 6 }}>
                      <b>На проверке:</b> р/с {r.request.account}, заявка от {dateTimeRu(r.request.sentAt)}
                      {r.details && '. Пока платим на прежний счёт'}
                    </div>
                  )}
                </td>
                <td>
                  <span className={`${s.badge} ${s[`b_${r.payoutStatus}`]}`}>{STATUS[r.payoutStatus]}</span>
                </td>
                <td>
                  {r.request ? (
                    <>
                      {r.accountId && <div style={{ marginBottom: 8 }}>{r.accountId}</div>}
                      {owner ? (
                        <Button aria-label={`Проверить реквизиты: ${r.legalName}`} onClick={() => (setDone(null), setError(null), setReview(r))}>
                          Проверить
                        </Button>
                      ) : (
                        <span className={s.muted}>решает владелец площадки</span>
                      )}
                    </>
                  ) : owner ? (
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input className={s.input} placeholder={r.accountId ?? 'account_id'} value={ids[r.id] ?? ''} onChange={(e) => setIds({ ...ids, [r.id]: e.target.value })} aria-label={`ID получателя для ${r.legalName}`} />
                      <Button
                        variant="outline"
                        disabled={!ids[r.id]?.trim()}
                        onClick={async () => {
                          setError(null);
                          try {
                            await api(`/admin/payouts/${r.id}/activate`, { accountId: ids[r.id] });
                            setIds({ ...ids, [r.id]: '' });
                            await load();
                          } catch (e) {
                            setError(isApiError(e) ? (e.errors ? Object.values(e.errors)[0] : e.message) : 'Ошибка');
                          }
                        }}
                      >
                        Подключить
                      </Button>
                    </div>
                  ) : (
                    (r.accountId ?? 'не указан')
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Registry key={decided} />
      {review?.request && (
        <PayoutReview
          supplier={review}
          request={review.request}
          onDone={(text) => (setReview(null), setDone(text), setDecided((n) => n + 1), void load())}
          onStale={(text) => (setReview(null), void load().then(() => setError(text)))}
          onClose={() => setReview(null)}
        />
      )}
    </>
  );
}
