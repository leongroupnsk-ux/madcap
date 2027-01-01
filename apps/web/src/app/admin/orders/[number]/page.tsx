'use client';

import {
  OPEN_RETURN, ORDER_STATUS_LABEL, RETURN_KIND_LABEL, RETURN_METHOD_LABEL, RETURN_STATUS_LABEL, SHIPMENT_EVENT_LABEL, SHIPMENT_STATUS_LABEL, cdekTrackUrl, dateRu, dateTimeRu, formatRub, sellerFault, type ReturnKind, type ReturnMethod,
} from '@aesculap/shared';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState, useRef } from 'react';
import s from '@/components/admin/admin.module.css';
import { ApproveReturn } from '@/components/returns/ApproveReturn';
import { Alert, Button, Field, Modal } from '@/components/ui';
import { api, isApiError } from '@/lib/api';

type Item = { id: string; title: string; sku: string; size: string; color: string; price: number; qty: number; returnedQty: number; image: string | null };
type ReturnRow = {
  id: string; status: string; kind: ReturnKind; amount: number; withDelivery: boolean; reason: string; rejectReason: string | null; disputeReason: string | null; method: ReturnMethod | null; address: string | null; note: string | null;
  trackNo: string | null; createdAt: string; sentAt: string | null; receivedAt: string | null; moneyUntil: string; canReceive: boolean; items: { itemId: string; qty: number; title: string }[];
};
type Shipment = {
  no: number; supplierId: string; supplier: string; status: string; deliveryType: string; address: string; entrance: string | null; comment: string | null; shipBy: string | null; handedOver: boolean; partialOpen: boolean; returnAddress: string; trackNo: string | null; cdekUuid: string | null; goodsTotal: number; deliveryPrice: number; commission: number;
  items: Item[]; events: { status: string; note: string | null; at: string }[]; payouts: { kind: string; amountGoods: number; commission: number; transferred: number; createdAt: string }[];
  returns: ReturnRow[];
};
type Order = {
  number: string; status: string; paymentStatus: string; paymentId: string | null; paymentMethod: string | null; settlement: 'split' | 'registry'; createdAt: string; paidAt: string | null; expiresAt: string; cancelReason: string | null;
  goodsTotal: number; deliveryTotal: number; total: number; customer: { email: string; name: string; phone: string; recipientEmail: string; deleted: boolean };
  refunds: { id: string; amount: number; reason: string; status: string; providerRefundId: string | null; lastError: string | null; nextAttemptAt: string | null; createdAt: string; held: boolean }[]; shipments: Shipment[];
};
const when = (d: string) => dateTimeRu(d, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
/** Возврат ждёт ЮKassa: ещё не отправлен, отправлен без ответа или принят, но деньги не ушли */
const refundState = (r: Order['refunds'][number]) => {
  if (r.status === 'succeeded') return 'возвращено';
  if (r.status === 'canceled') return `отклонён${r.lastError ? `: ${r.lastError}` : ''}`;
  if (r.providerRefundId) return 'принят ЮKassa, деньги в пути';
  if (r.held) return `${r.lastError}.`;
  return `${r.lastError ?? 'отправляется'}${r.nextAttemptAt ? ` · следующая попытка ${when(r.nextAttemptAt)}` : ''}`;
};
const CLOSED = ['delivered', 'cancelled', 'rejected', 'awaiting_payment'];

/** Что при отмене будет с самой посылкой */
const aboutParcel = (sh: Shipment) => {
  if (sh.status === 'lost') return 'Возмещение за утраченную посылку оформите в личном кабинете СДЭК.';
  if (['returning', 'returned'].includes(sh.status)) return 'Посылку СДЭК возвращает поставщику сам.';
  if (sh.handedOver) return 'Посылка уже у СДЭК: её возврат поставщику оформите в личном кабинете СДЭК, сама она не вернётся.';
  return 'Накладная СДЭК, если она есть, удалится сама.';
};

/** Карточка заказа для поддержки (ТЗ §8): всё о заказе, ручная отмена и возврат, перечитывание платежа. */
export default function AdminOrderPage() {
  const { number } = useParams<{ number: string }>();
  const [o, setO] = useState<Order | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cancel, setCancel] = useState<{ no: number; reason: string } | null>(null);
  const [refund, setRefund] = useState<{ no: number; qty: Record<string, number>; withDelivery: boolean; reason: string } | null>(null);
  const [approve, setApprove] = useState<{ r: ReturnRow; address: string } | null>(null);
  /** Отказ или деньги по заявке на возврат */
  const [decide, setDecide] = useState<{ r: ReturnRow; no: number; refund: boolean; reason: string; withDelivery: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  // Номер формы возврата держим, пока сервер не подтвердил итог: если ответ потерялся, та же форма не вернёт деньги дважды
  const forms = useRef(new Map<number, string>());

  useEffect(() => {
    api<Order>(`/admin/orders/${number}`).then(setO).catch((e) => setError(isApiError(e) ? e.message : 'Ошибка'));
  }, [number]);

  const run = async (fn: () => Promise<Order>, form?: number) => {
    setBusy(true);
    setError(null);
    try {
      setO(await fn());
      return true;
    } catch (e) {
      const known = isApiError(e) && e.status < 500;
      // Прежний возврат из этой формы уже прошёл: следующее нажатие — новый возврат, а не повтор
      if (isApiError(e) && e.status === 409 && form !== undefined) forms.current.delete(form);
      // Итог неизвестен или отрицательный: показываем заказ таким, какой он на сервере
      const fresh = await api<Order>(`/admin/orders/${number}`).catch(() => null);
      if (fresh) setO(fresh);
      const text = isApiError(e) ? (e.errors ? Object.values(e.errors)[0] : e.message) : 'Нет связи с сервером';
      setError(known ? text : `${text}. Проверьте блок «Деньги»: операция могла пройти.`);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const formId = (no: number) => {
    if (!forms.current.has(no)) forms.current.set(no, crypto.randomUUID());
    return forms.current.get(no);
  };
  const openRefund = (no: number) => {
    setError(null);
    setRefund({ no, qty: {}, withDelivery: false, reason: '' });
  };
  const refunding = refund && o?.shipments.find((x) => x.no === refund.no);

  if (!o) return error ? <Alert tone="error">{error}</Alert> : null;
  return (
    <>
      <Link href="/admin/orders" className={s.link}>
        ← К заказам
      </Link>
      <div className={s.head} style={{ marginTop: 12 }}>
        <div>
          <div className="eyebrow">Заказ</div>
          <h1>№ {o.number}</h1>
          <div className={s.muted}>
            {ORDER_STATUS_LABEL[o.status]} · оплата: {o.paymentStatus}
            {o.paymentMethod && ` · ${o.paymentMethod}`}
            {o.settlement === 'registry' && ' · без сплита, поставщикам — реестром'}
            {o.cancelReason && ` · ${o.cancelReason}`}
          </div>
        </div>
        {o.paymentId && (
          <Button variant="outline" disabled={busy} onClick={() => run(() => api<Order>(`/admin/orders/${o.number}/sync-payment`, {}))}>
            Перечитать платёж
          </Button>
        )}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      <div className={s.detail} style={{ marginTop: 16 }}>
        <div style={{ display: 'grid', gap: 16, minWidth: 0 }}>
          {o.shipments.map((sh) => (
            <section key={sh.no} className={`${s.panel} ${s.scroll}`}>
              <div className={s.head} style={{ marginBottom: 8 }}>
                <h2 style={{ margin: 0 }}>
                  {sh.no}. <Link href={`/admin/suppliers/${sh.supplierId}`}>{sh.supplier}</Link>
                </h2>
                <div className={s.actions}>
                  <span className={`${s.badge} ${s[`b_s_${sh.status}`] ?? ''}`}>{SHIPMENT_STATUS_LABEL[sh.status]}</span>
                  {o.status === 'paid' && (
                    <Button variant="outline" disabled={busy} onClick={() => openRefund(sh.no)}>
                      Возврат
                    </Button>
                  )}
                  {!CLOSED.includes(sh.status) && (
                    <Button variant="ghost" disabled={busy} onClick={() => (setError(null), setCancel({ no: sh.no, reason: '' }))}>
                      Отменить
                    </Button>
                  )}
                </div>
              </div>
              <p className={s.muted}>
                {sh.deliveryType === 'pvz' ? 'ПВЗ' : 'Курьер'} · {sh.address}
                {sh.entrance && `, ${sh.entrance}`}
                {sh.comment && ` · комментарий: ${sh.comment}`}
                {sh.trackNo && (
                  <>
                    {' · трек '}
                    <a href={cdekTrackUrl(sh.trackNo)} target="_blank" rel="noreferrer" className={s.link}>
                      {sh.trackNo}
                    </a>
                  </>
                )}
                {sh.cdekUuid && ` · uuid СДЭК ${sh.cdekUuid}`}
              </p>
              {sh.shipBy && <p className={new Date(sh.shipBy) < new Date() ? s.neg : s.muted}>Поставщик должен сдать посылку в СДЭК до {dateRu(sh.shipBy)}</p>}
              {sh.partialOpen && (
                <div className={s.notice} style={{ marginTop: 10 }}>
                  <b>Вручена часть вещей</b>
                  <div>Остальное едет обратно к поставщику. Уточните у покупателя, что он не забрал, и верните за это деньги кнопкой «Возврат». Если возвращать нечего, закройте вопрос.</div>
                  <div className={s.actions} style={{ marginTop: 8 }}>
                    <Button variant="outline" disabled={busy} onClick={() => run(() => api<Order>(`/admin/orders/${o.number}/shipments/${sh.no}/partial-settled`, {}))}>
                      Вопрос решён
                    </Button>
                  </div>
                </div>
              )}
              {sh.returns.map((r) => (
                <div key={r.id} className={s.notice} style={{ marginTop: 10 }}>
                  <b>
                    Возврат · {formatRub(r.amount)}
                    {r.withDelivery && ' вместе с доставкой'} · {RETURN_STATUS_LABEL[r.status]}
                  </b>
                  <div>
                    {when(r.createdAt)} · {RETURN_KIND_LABEL[r.kind]} · {r.items.map((x) => `${x.title} × ${x.qty}`).join(', ')}
                  </div>
                  <div>Покупатель: {r.reason}</div>
                  {r.method && (
                    <div>
                      {RETURN_METHOD_LABEL[r.method]}
                      {r.address && `: ${r.address}`}
                      {r.trackNo && ` · трек ${r.trackNo}`}
                    </div>
                  )}
                  {r.rejectReason && <div>Отказ: {r.rejectReason}</div>}
                  {r.disputeReason && r.status === 'disputed' && <div className={s.neg}>{r.disputeReason}</div>}
                  {OPEN_RETURN.includes(r.status) && (
                    <>
                      <div>
                        {r.receivedAt ? 'Вещь у поставщика' : r.sentAt ? 'Вещь в пути к поставщику' : 'Вещь у покупателя'}. {new Date(r.moneyUntil) > new Date() ? `По закону деньги нужно вернуть до ${dateRu(r.moneyUntil)}.` : `Законный срок возврата денег прошёл ${dateRu(r.moneyUntil)}.`}
                      </div>
                      <div className={s.actions} style={{ marginTop: 8 }}>
                        <Button disabled={busy} onClick={() => (setError(null), setDecide({ r, no: sh.no, refund: true, reason: '', withDelivery: r.withDelivery }))}>
                          Вернуть деньги
                        </Button>
                        {['requested', 'disputed'].includes(r.status) && !r.sentAt && !r.receivedAt && (
                          <Button variant="outline" disabled={busy} onClick={() => (setError(null), setApprove({ r, address: sh.returnAddress }))}>
                            Согласовать отправку
                          </Button>
                        )}
                        <Button variant="ghost" disabled={busy} onClick={() => (setError(null), setDecide({ r, no: sh.no, refund: false, reason: '', withDelivery: false }))}>
                          Отказать
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              ))}
              <table className={s.table}>
                <tbody>
                  {sh.items.map((i) => (
                    <tr key={i.id}>
                      <td>
                        {i.title}
                        <div className={s.muted}>
                          {i.sku} · {i.size} · {i.color}
                        </div>
                      </td>
                      <td>
                        {i.qty} шт.{i.returnedQty > 0 && <div className={s.neg}>возвращено {i.returnedQty}</div>}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{formatRub(i.price * i.qty)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className={s.muted} style={{ marginTop: 8 }}>
                Товары {formatRub(sh.goodsTotal)} · доставка {formatRub(sh.deliveryPrice)} · комиссия {formatRub(sh.commission)}
              </p>
              <ul className={s.events} style={{ marginTop: 10 }}>
                {sh.events.map((e, n) => (
                  <li key={n}>
                    <span>
                      {SHIPMENT_EVENT_LABEL[e.status] ?? e.status}
                      {e.note && <span className={s.muted}> · {e.note}</span>}
                    </span>
                    <span className={s.muted}>{when(e.at)}</span>
                  </li>
                ))}
              </ul>
              {sh.payouts.length > 0 && (
                <p className={s.muted} style={{ marginTop: 8 }}>
                  Перечисления поставщику: {sh.payouts.map((p) => `${p.kind === 'sale' ? '+' : ''}${formatRub(p.transferred)}`).join(', ')}
                </p>
              )}
            </section>
          ))}
        </div>
        <div className={s.detailSide}>
          <section className={s.panel}>
            <h2>Покупатель</h2>
            <div className={s.kv}>
              <div>
                <span>Аккаунт</span>
                <b style={{ wordBreak: 'break-all' }}>{o.customer.deleted ? 'удалён' : o.customer.email}</b>
              </div>
              <div>
                <span>Получатель</span>
                <b>{o.customer.name}</b>
              </div>
              <div>
                <span>Телефон</span>
                <a href={`tel:${o.customer.phone}`}>{o.customer.phone}</a>
              </div>
              <div>
                <span>Email для чека</span>
                <span style={{ wordBreak: 'break-all' }}>{o.customer.recipientEmail}</span>
              </div>
            </div>
          </section>
          <section className={s.panel}>
            <h2>Деньги</h2>
            <div className={s.kv}>
              <div>
                <span>Товары</span>
                <b>{formatRub(o.goodsTotal)}</b>
              </div>
              <div>
                <span>Доставка</span>
                <b>{formatRub(o.deliveryTotal)}</b>
              </div>
              <div>
                <span>Итого</span>
                <b>{formatRub(o.total)}</b>
              </div>
              {o.paymentId && <p className={s.muted} style={{ wordBreak: 'break-all' }}>Платёж {o.paymentId}</p>}
            </div>
            {o.refunds.length > 0 && (
              <ul className={s.events} style={{ marginTop: 12 }}>
                {o.refunds.map((r) => (
                  <li key={r.id}>
                    <span>
                      −{formatRub(r.amount)} <span className={s.muted}>· {r.reason}</span>
                    </span>
                    <span className={r.status === 'canceled' || (r.status === 'pending' && r.lastError) ? s.neg : s.muted} style={{ wordBreak: 'break-word' }}>
                      {refundState(r)}
                      {r.held && (
                        <>
                          {' '}
                          <button type="button" className={s.link} disabled={busy} onClick={() => run(() => api<Order>(`/admin/orders/${o.number}/refunds/${r.id}/resolve`, { returned: true }))}>
                            Деньги уже вернули
                          </button>{' '}
                          <button type="button" className={s.link} disabled={busy} onClick={() => run(() => api<Order>(`/admin/orders/${o.number}/refunds/${r.id}/resolve`, { returned: false }))}>
                            Отправить
                          </button>
                        </>
                      )}
                      {r.status === 'pending' && !r.held && (
                        <>
                          {' '}
                          <button type="button" className={s.link} disabled={busy} onClick={() => run(() => api<Order>(`/admin/orders/${o.number}/refunds/${r.id}/retry`, {}))}>
                            Повторить
                          </button>
                        </>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      {cancel && (
        <Modal eyebrow={`Отправление ${cancel.no}`} title="Отменить с возвратом денег" onClose={() => setCancel(null)}>
          <p className={s.muted} style={{ marginBottom: 12 }}>
            Покупателю вернутся деньги за товары и доставку.{' '}
            {aboutParcel(o.shipments.find((x) => x.no === cancel.no)!)}
          </p>
          <Field label="Причина" value={cancel.reason} onChange={(e) => setCancel({ ...cancel, reason: e.target.value })} />
          {error && <Alert tone="error">{error}</Alert>}
          <div style={{ marginTop: 12 }}>
            <Button disabled={busy || cancel.reason.trim().length < 3} onClick={async () => (await run(() => api<Order>(`/admin/orders/${o.number}/shipments/${cancel.no}/cancel`, { reason: cancel.reason, handedOver: o.shipments.find((x) => x.no === cancel.no)!.handedOver }))) && setCancel(null)}>
              Отменить отправление
            </Button>
          </div>
        </Modal>
      )}

      {approve && (
        <ApproveReturn
          r={approve.r}
          address={approve.address}
          busy={busy}
          error={error}
          onClose={() => setApprove(null)}
          onSubmit={async (body) => {
            if (await run(() => api<Order>(`/admin/orders/${o.number}/returns/${approve.r.id}/approve`, body))) setApprove(null);
          }}
        />
      )}

      {decide && (
        <Modal eyebrow={`Отправление ${decide.no}`} title={decide.refund ? 'Вернуть деньги' : 'Отказать в возврате'} onClose={() => setDecide(null)}>
          {decide.refund ? (
            <>
              <p className={s.muted} style={{ marginBottom: 12 }}>
                Вещи: {decide.r.items.map((x) => `${x.title} × ${x.qty}`).join(', ')}. Решение окончательное, даже если вещь ещё в пути.
              </p>
              <label style={{ display: 'flex', gap: 8, fontSize: 14 }}>
                <input type="checkbox" checked={decide.withDelivery} onChange={(e) => setDecide({ ...decide, withDelivery: e.target.checked })} />
                Вернуть и доставку заказа ({formatRub(o.shipments.find((x) => x.no === decide.no)!.deliveryPrice)})
              </label>
            </>
          ) : (
            <>
              <p className={s.muted} style={{ marginBottom: 12 }}>
                {sellerFault(decide.r.kind) ? 'Основание для отказа: брака нет или он появился по вине покупателя.' : 'Основание для отказа: вещь носили или она потеряла товарный вид. Отсутствие бирки основанием не считается.'} Решение поддержки
                покупатель оспорить на сайте не сможет.{(decide.r.sentAt || decide.r.receivedAt) && ` Вещь ${decide.r.receivedAt ? 'у поставщика' : 'в пути к поставщику'}: мы напишем ему, что её нужно вернуть покупателю.`}
              </p>
              <Field label="Причина для покупателя" value={decide.reason} onChange={(e) => setDecide({ ...decide, reason: e.target.value })} maxLength={500} />
            </>
          )}
          {error && <Alert tone="error">{error}</Alert>}
          <div style={{ marginTop: 12 }}>
            <Button
              disabled={busy || (!decide.refund && decide.reason.trim().length < 3)}
              onClick={async () => {
                const path = `/admin/orders/${o.number}/returns/${decide.r.id}`;
                if (await run(() => (decide.refund ? api<Order>(`${path}/refund`, { withDelivery: decide.withDelivery }) : api<Order>(`${path}/reject`, { reason: decide.reason })))) setDecide(null);
              }}
            >
              {decide.refund ? 'Вернуть деньги' : 'Отказать'}
            </Button>
          </div>
        </Modal>
      )}

      {refund && refunding && (
        <Modal eyebrow={`Отправление ${refund.no}`} title="Частичный возврат" onClose={() => setRefund(null)}>
          <div style={{ display: 'grid', gap: 10 }}>
            {refunding.items
              .filter((i) => i.qty > i.returnedQty)
              .map((i) => (
                <label key={i.id} style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 14 }}>
                  <input
                    type="number"
                    min={0}
                    max={i.qty - i.returnedQty}
                    className={s.input}
                    style={{ width: 70 }}
                    value={refund.qty[i.id] ?? 0}
                    onChange={(e) => setRefund({ ...refund, qty: { ...refund.qty, [i.id]: Math.max(0, Math.min(i.qty - i.returnedQty, Number(e.target.value))) } })}
                  />
                  {i.title}, {i.size} · {formatRub(i.price)}
                </label>
              ))}
            <label style={{ display: 'flex', gap: 8, fontSize: 14 }}>
              <input type="checkbox" checked={refund.withDelivery} onChange={(e) => setRefund({ ...refund, withDelivery: e.target.checked })} />
              Вернуть доставку ({formatRub(refunding.deliveryPrice)})
            </label>
            <Field label="Причина" value={refund.reason} onChange={(e) => setRefund({ ...refund, reason: e.target.value })} placeholder="Брак шва" />
            {error && <Alert tone="error">{error}</Alert>}
            <Button
              disabled={busy || refund.reason.trim().length < 3}
              onClick={async () => {
                const items = Object.entries(refund.qty)
                  .filter(([, q]) => q > 0)
                  .map(([itemId, qty]) => ({ itemId, qty }));
                const body = { requestId: formId(refund.no), items, withDelivery: refund.withDelivery, reason: refund.reason };
                if (!(await run(() => api<Order>(`/admin/orders/${o.number}/shipments/${refund.no}/refund`, body), refund.no))) return;
                forms.current.delete(refund.no);
                setRefund(null);
              }}
            >
              Вернуть деньги
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}
