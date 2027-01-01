'use client';

import { RETURN_KIND_LABEL, RETURN_METHOD_LABEL, RETURN_STATUS_LABEL, SHIPMENT_EVENT_LABEL, sellerFault, cdekTrackUrl, commissionRu, formatRub, dateRu, dateTimeRu, type ReturnKind, type ReturnMethod } from '@aesculap/shared';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import s from '@/components/supplier/cabinet.module.css';
import { ApproveReturn } from '@/components/returns/ApproveReturn';
import { SupportHint } from '@/components/support/Support';
import { Alert, Button, Field, Modal } from '@/components/ui';
import { api, errorText, isApiError } from '@/lib/api';
import { StatusBadge, nextAction } from '../OrdersTable';

type ReturnRow = {
  id: string; status: string; kind: ReturnKind; amount: number; withDelivery: boolean; reason: string; rejectReason: string | null; disputeReason: string | null; method: ReturnMethod | null; address: string | null; note: string | null;
  trackNo: string | null; createdAt: string; sentAt: string | null; receivedAt: string | null; moneyUntil: string; canReceive: boolean; sendBack: boolean; paidApart: boolean; items: { itemId: string; qty: number; title: string }[];
};
type Detail = {
  id: string; number: string; status: string; createdAt: string; paidAt: string | null; overdue: boolean; shipBy: string | null; goodsTotal: number; commission: number; commissionBp: number;
  deliveryType: 'pvz' | 'courier'; address: string; entrance: string | null; comment: string | null; deliveryPrice: number; eta: string | null; trackNo: string | null; hasWaybill: boolean; rejectReason: string | null;
  customer: { name: string; phone: string | null; email: string | null };
  items: { id: string; sku: string; title: string; size: string; heightRange: string | null; color: string; price: number; qty: number; returnedQty: number; image: string | null }[];
  events: { status: string; note: string | null; at: string }[];
  returns: ReturnRow[]; returnAddress: string;
};

const when = (d: string) => dateTimeRu(d, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Детали отправления в кабинете поставщика (ТЗ §7.5). */
export function ShipmentDetail({ id }: { id: string }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reject, setReject] = useState<{ kind: 'order' | 'return'; id: string; fault?: boolean; received?: boolean } | null>(null);
  const [approve, setApprove] = useState<ReturnRow | null>(null);
  const [reason, setReason] = useState('');
  // Почему отклоняем заказ: нет вещей (тогда они снимаются с продажи) или другая причина
  const [absent, setAbsent] = useState(true);
  const [gone, setGone] = useState<Set<string>>(new Set());

  const load = () => api<Detail>(`/supplier/orders/${id}`).then((x) => (setD(x), setError(null))).catch((e) => setError(errorText(e)));
  useEffect(() => void load(), [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (path: string, body: object = {}) => {
    setBusy(true);
    setError(null);
    try {
      setD(await api<Detail>(path, body));
      return true;
    } catch (e) {
      setError(isApiError(e) ? (e.errors ? Object.values(e.errors)[0] : e.message) : 'Нет связи с сервером');
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!d) return error ? <Alert tone="error" onRetry={load}>{error}</Alert> : null;
  const next = nextAction(d);

  const count = d.items.reduce((n, i) => n + i.qty, 0);
  return (
    <>
      <Link href="/supplier/orders" className={s.back}>
        ← К заказам
      </Link>
      <div className={`${s.head} ${s.detailHead}`}>
        <div>
          <div className="eyebrow">Детали заказа</div>
          <div className={s.titleRow}>
            <h1>{d.number}</h1>
            <StatusBadge status={d.status} overdue={d.overdue} />
          </div>
        </div>
        <div className={s.actions}>
          {['new', 'confirmed'].includes(d.status) && (
            <Button variant="ghost" className={s.rowBtn} disabled={busy} onClick={() => {
                setAbsent(true);
                setReason('');
                // Вещь одна — выбирать не из чего
                setGone(new Set(d.items.length === 1 ? [d.items[0].id] : []));
                setReject({ kind: 'order', id: d.id });
              }}>
              Отклонить
            </Button>
          )}
          {next && (
            <Button className={`${s.rowBtn} ${s.rowBtnWide}`} disabled={busy} onClick={() => run(`/supplier/orders/${d.id}/${next[0]}`)}>
              {busy && next[0] === 'waybill' ? 'Создаём накладную…' : next[1]}
            </Button>
          )}
        </div>
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {d.overdue && d.status === 'new' && <div className={s.notice}>Заказ ждёт подтверждения больше суток. Неподтверждённый за 48 часов заказ отменяется с возвратом денег покупателю.</div>}
      {d.shipBy && (
        <div className={s.notice}>
          {d.overdue ? `Посылку нужно было сдать в СДЭК до ${dateRu(d.shipBy)}. Сдайте её как можно скорее: покупатель ждёт, поддержка уже знает.` : `Сдайте посылку в СДЭК до ${dateRu(d.shipBy)} включительно.`}
          {d.hasWaybill && ' Накладная готова, статус сменится, когда СДЭК примет посылку.'}
          {d.overdue && (
            <SupportHint subject={`Заказ № ${d.number}`} className={s.noticeHint}>
              Не получается отправить? Напишите в поддержку.
            </SupportHint>
          )}
        </div>
      )}
      {d.status === 'returning' && <div className={s.notice}>Покупатель не получил посылку, СДЭК везёт её обратно к вам. Когда она вернётся, внесите вещи в остаток.</div>}
      {d.status === 'returned' && <div className={s.notice}>Посылка вернулась к вам. Проверьте вещи и внесите их в остаток: сами они в продажу не возвращаются.</div>}
      {d.status === 'lost' && (
        <div className={s.notice}>
          СДЭК сообщил, что посылка утрачена. Поддержка займётся возмещением и напишет вам.
          <SupportHint subject={`Заказ № ${d.number}`} className={s.noticeHint}>
            Есть вопросы? Напишите в поддержку.
          </SupportHint>
        </div>
      )}
      {d.status === 'rejected' && d.rejectReason && <div className={s.notice}>Вы отклонили заказ: {d.rejectReason}</div>}

      {/* Кадр .Partner-Orders-Order: слева состав и итог, справа клиент (мятная) и доставка (тёмная) */}
      <div className={s.orderGrid}>
        <div className={s.orderMain}>
          <section className={s.panel}>
            <div className="eyebrow">Товары · {count}</div>
            <ul className={s.orderItems}>
              {d.items.map((i) => (
                <li key={i.id}>
                  {i.image ? <img src={i.image} alt="" className={s.orderThumb} /> : <span className={s.orderThumb} />}
                  <div className={s.orderItemText}>
                    <b>{i.title}</b>
                    <span>
                      Артикул {i.sku} · Размер {i.size}
                      {i.heightRange && ` (${i.heightRange})`}
                      {i.color && ` · ${i.color}`} · {i.qty} шт.
                    </span>
                    {i.returnedQty > 0 && <span className={s.neg}>Возвращено: {i.returnedQty} шт.</span>}
                  </div>
                  <strong>{formatRub(i.price * i.qty)}</strong>
                </li>
              ))}
            </ul>
            <div className={s.orderTotal}>
              <span>Итого</span>
              <span>{formatRub(d.goodsTotal)}</span>
            </div>
            <div className={s.orderFees}>
              <div>
                <span>Комиссия {commissionRu(d.commission, d.goodsTotal, d.commissionBp)}</span>
                <span className={s.neg}>−{formatRub(d.commission)}</span>
              </div>
              <div>
                <span>Вам будет перечислено</span>
                <b>{formatRub(d.goodsTotal - d.commission)}</b>
              </div>
            </div>
          </section>

          {d.returns.length > 0 && (
            <section className={s.panel}>
              <div className="eyebrow">Возвраты</div>
              <div className={s.orderSection}>
                {d.returns.map((r) => {
                  const open = ['requested', 'approved', 'sent', 'received', 'disputed'].includes(r.status);
                  return (
                    <div key={r.id} className={s.returnRow}>
                      <div>
                        <span className={`${s.badge} ${s[`b_${r.status === 'refunded' ? 'approved' : r.status === 'rejected' ? 'rejected' : r.status === 'cancelled' ? 'draft' : 'requested'}`]}`}>
                          {r.status === 'requested' ? 'Ждёт вашего ответа' : r.status === 'received' ? 'Вещь у вас' : RETURN_STATUS_LABEL[r.status]}
                        </span>{' '}
                        <span className={s.muted}>{when(r.createdAt)}</span>
                      </div>
                      <div>
                        {r.items.map((x) => `${x.title} × ${x.qty}`).join(', ')} · <b>{formatRub(r.amount)}</b>
                        {r.withDelivery && ' вместе с доставкой'}
                      </div>
                      <div className={s.muted}>
                        {RETURN_KIND_LABEL[r.kind]}. {r.reason}
                      </div>
                      {r.method && open && (
                        <div className={s.muted}>
                          {RETURN_METHOD_LABEL[r.method]}
                          {r.address && `: ${r.address}`}
                          {r.trackNo && (
                            <>
                              {' · трек '}
                              {r.method === 'cdek' ? (
                                <a href={cdekTrackUrl(r.trackNo)} target="_blank" rel="noreferrer">
                                  {r.trackNo} ↗
                                </a>
                              ) : (
                                r.trackNo
                              )}
                            </>
                          )}
                        </div>
                      )}
                      {r.status === 'disputed' && (
                        <div>
                          {r.disputeReason}. Поддержка решит сама, но вы можете сразу вернуть деньги.
                          <SupportHint subject={`Возврат, заказ № ${d.number}`} className={s.noticeHint}>
                            Есть что добавить? Напишите в поддержку.
                          </SupportHint>
                        </div>
                      )}
                      {r.rejectReason && <div className={s.muted}>Отказ: {r.rejectReason}</div>}
                      {r.paidApart && <div>Возврат денег за эти вещи оформлен отдельно от этой заявки.{(r.sentAt || r.receivedAt) && ' Если вещь у вас, обратно её не отправляйте.'}</div>}
                      {r.sendBack && <div>{r.receivedAt ? 'Верните' : 'Вещь в пути к вам. Когда придёт, верните'} её покупателю: свяжитесь с ним и договоритесь об отправке.</div>}
                      {open && <div className={s.muted}>{new Date(r.moneyUntil) > new Date() ? `По закону деньги нужно вернуть до ${dateRu(r.moneyUntil)}.` : `Законный срок возврата денег прошёл ${dateRu(r.moneyUntil)}.`}</div>}
                      <div className={s.actions}>
                        {r.status === 'requested' && (
                          <Button className={s.rowBtn} disabled={busy} onClick={() => (setError(null), setApprove(r))}>
                            Принять возврат
                          </Button>
                        )}
                        {r.canReceive && (
                          <Button className={s.rowBtn} disabled={busy} onClick={() => run(`/supplier/returns/${r.id}/received`)}>
                            Вещь получена
                          </Button>
                        )}
                        {['received', 'disputed'].includes(r.status) && (
                          <Button className={s.rowBtn} disabled={busy} onClick={() => run(`/supplier/returns/${r.id}/refund`)}>
                            Вернуть {formatRub(r.amount)}
                          </Button>
                        )}
                        {['requested', 'received'].includes(r.status) && (
                          <Button className={s.rowBtn} variant="outline" disabled={busy} onClick={() => (setError(null), setReason(''), setReject({ kind: 'return', id: r.id, fault: sellerFault(r.kind), received: Boolean(r.receivedAt) }))}>
                            Отказать
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          <section className={s.panel}>
            <div className="eyebrow">История</div>
            <ul className={`${s.events} ${s.orderSection}`}>
              {d.events.map((e, i) => (
                <li key={i}>
                  <span>
                    {SHIPMENT_EVENT_LABEL[e.status] ?? e.status}
                    {e.note && <span className={s.muted}> · {e.note}</span>}
                  </span>
                  <span className={s.muted}>{when(e.at)}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>

        <aside className={s.orderSide}>
          <section className={s.mintCard}>
            <div className="eyebrow">Клиент</div>
            <p className={s.cardTitle}>{d.customer.name}</p>
            {d.customer.phone || d.customer.email ? (
              <p className={s.cardText}>
                {d.customer.phone && <a href={`tel:${d.customer.phone}`}>{d.customer.phone}</a>}
                {d.customer.phone && d.customer.email && <br />}
                {d.customer.email && <span className={s.breakAll}>{d.customer.email}</span>}
              </p>
            ) : (
              <p className={s.cardText}>Контакты скрыты после завершения заказа.</p>
            )}
          </section>
          <section className={s.darkCard}>
            <div className="eyebrow">Доставка</div>
            <p className={s.cardMain}>
              {d.deliveryType === 'pvz' ? 'ПВЗ СДЭК' : 'Курьер СДЭК'} · {d.address}
              {d.entrance && `, ${d.entrance}`}
            </p>
            {d.comment && <p className={s.cardText}>Комментарий курьеру: {d.comment}</p>}
            {d.eta && <p className={s.cardText}>Ожидаемая дата: {dateRu(d.eta)}</p>}
            {d.trackNo && (
              <p className={s.cardText}>
                Трек:{' '}
                <a href={cdekTrackUrl(d.trackNo)} target="_blank" rel="noreferrer">
                  {d.trackNo} ↗
                </a>
              </p>
            )}
            {d.hasWaybill && (
              <div className={s.cardLinks}>
                <a href={`/api/supplier/orders/${d.id}/documents/waybill`}>Накладная PDF</a>
                <a href={`/api/supplier/orders/${d.id}/documents/barcode`}>Этикетка PDF</a>
              </div>
            )}
          </section>
        </aside>
      </div>

      {approve && (
        <ApproveReturn
          r={approve}
          address={d.returnAddress}
          busy={busy}
          error={error}
          onClose={() => setApprove(null)}
          onSubmit={async (body) => {
            if (await run(`/supplier/returns/${approve.id}/approve`, body)) setApprove(null);
          }}
        />
      )}

      {reject && (
        <Modal eyebrow={`№ ${d.number}`} title={reject.kind === 'order' ? 'Отклонить заказ' : 'Отказать в возврате'} onClose={() => setReject(null)}>
          <p className={s.muted} style={{ marginBottom: 12 }}>
            {reject.kind === 'order'
              ? 'Покупателю вернутся деньги за товары и доставку этого отправления.'
              : reject.fault
                ? 'Отказать можно, если брака нет или он появился по вине покупателя. Покупатель увидит причину и сможет оспорить отказ.'
                : 'Отказать можно, только если вещь носили или она потеряла товарный вид. Без бирки или коробки вещь тоже принимают. Покупатель увидит причину и сможет оспорить отказ.'}
          </p>
          {reject.kind === 'return' && reject.received && (
            <p className={s.muted} style={{ marginBottom: 12 }}>
              Вещь нужно вернуть покупателю: после отказа свяжитесь с ним и отправьте её. Телефон и почта останутся в заказе.
            </p>
          )}
          {reject.kind === 'order' && (
            <>
              <fieldset className={s.choice}>
                <legend>Почему отклоняете</legend>
                <label>
                  <input type="radio" name="why" checked={absent} onChange={() => setAbsent(true)} />
                  Нет в наличии
                </label>
                <label>
                  <input type="radio" name="why" checked={!absent} onChange={() => setAbsent(false)} />
                  Другая причина
                </label>
              </fieldset>
              {absent && (
                <fieldset className={s.choice}>
                  <legend>Каких вещей нет</legend>
                  {d.items.map((i) => (
                    <label key={i.id}>
                      <input
                        type="checkbox"
                        checked={gone.has(i.id)}
                        onChange={(e) => {
                          const next = new Set(gone);
                          if (e.target.checked) next.add(i.id);
                          else next.delete(i.id);
                          setGone(next);
                        }}
                      />
                      <span>
                        {i.title} · {[i.size, i.heightRange, i.color].filter(Boolean).join(', ')}
                      </span>
                    </label>
                  ))}
                </fieldset>
              )}
              <p className={s.muted} style={{ marginBottom: 12 }}>
                {absent ? 'Отмеченные вещи снимем с продажи: остаток станет 0, пока вы не впишете новый или не придёт поставка. Остальные вернутся в продажу.' : 'Все вещи из заказа вернутся в продажу.'}
              </p>
            </>
          )}
          {!(reject.kind === 'order' && absent) && (
            <Field label="Причина" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={reject.kind === 'order' ? 'Не успеваем собрать заказ' : 'Товар был в использовании'} maxLength={500} />
          )}
          {error && <Alert tone="error">{error}</Alert>}
          <div className={s.actions} style={{ marginTop: 14 }}>
            <Button
              disabled={busy || (reject.kind === 'order' && (absent ? !gone.size : !reason.trim()))}
              onClick={async () => {
                const ok = await run(
                  reject.kind === 'order' ? `/supplier/orders/${reject.id}/reject` : `/supplier/returns/${reject.id}/reject`,
                  reject.kind === 'order' ? (absent ? { outOfStock: [...gone] } : { reason }) : { reason },
                );
                if (ok) {
                  setReject(null);
                  setReason('');
                }
              }}
            >
              {reject.kind === 'order' ? 'Отклонить и вернуть деньги' : 'Отказать'}
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}
