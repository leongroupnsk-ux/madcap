'use client';

import {
  RETURN_ANSWER_DAYS, RETURN_KIND_LABEL, RETURN_METHOD_LABEL, RETURN_MONEY_DAYS, RETURN_STATUS_LABEL, cdekTrackUrl, dateRu, formatRub, plural, sellerFault, type ReturnKind, type ReturnMethod,
} from '@aesculap/shared';
import { useState } from 'react';
import { SupportText } from '@/components/support/Support';
import { Alert, Button, Field, Modal } from '@/components/ui';
import o from '@/components/shop/order.module.css';
import type { OrderData, Shipment } from './OrderView';

export type ReturnRow = {
  id: string; status: string; kind: ReturnKind; amount: number; withDelivery: boolean; reason: string; rejectReason: string | null; method: ReturnMethod | null; address: string | null; note: string | null;
  trackNo: string | null; moneyUntil: string; items: { itemId: string; qty: number; title: string }[]; sentAt: string | null; receivedAt: string | null; canCancel: boolean; canAppeal: boolean; final: boolean;
  /** Отказали, а вещь не у покупателя: её вернут. paidApart — деньги за эти вещи вернули отдельно от заявки */
  sendBack: boolean; sendBackBySupport: boolean; paidApart: boolean;
};
/** Отправляет действие на сервер; true — получилось, ошибка — в error */
type Call = (path: string, body: object) => Promise<boolean>;

const TONE: Record<string, string> = { rejected: o.statusBad, refunded: o.status, cancelled: o.statusOff };

/** Что происходит с возвратом и что делать покупателю */
function Next({ r, subject }: { r: ReturnRow; subject: string }) {
  // После спора законный день мог уже пройти
  const money = new Date(r.moneyUntil) > new Date() ? `Деньги вернём не позже ${dateRu(r.moneyUntil)}.` : 'Деньги вернём сразу, как решится вопрос с вещью.';
  if (r.status === 'requested') return <p>Поставщик ответит в течение {RETURN_ANSWER_DAYS} дней, иначе решит поддержка. {money}</p>;
  if (r.status === 'approved') {
    if (r.method === 'pickup') return <p>Вещь заберёт курьер поставщика{r.note ? `: ${r.note}` : ''}. {money}</p>;
    return (
      <>
        <p>
          <b>Отправьте вещь: {r.method === 'post' ? 'Почтой России' : 'через СДЭК'}.</b> Адрес: {r.address}
        </p>
        {r.note && <p>{r.note}</p>}
        <p>{sellerFault(r.kind) ? 'Дорогу обратно оплачивает поставщик: оформите отправку «за счёт получателя».' : 'Дорогу обратно оплачиваете вы.'} {money}</p>
      </>
    );
  }
  if (r.status === 'sent') {
    return (
      <p>
        {r.trackNo ? (
          <>
            Трек-номер:{' '}
            {r.method === 'cdek' ? (
              <a href={cdekTrackUrl(r.trackNo)} target="_blank" rel="noreferrer" className={o.track}>
                {r.trackNo} ↗
              </a>
            ) : (
              r.trackNo
            )}
            .{' '}
          </>
        ) : null}
        {money}
      </p>
    );
  }
  if (r.status === 'received') return <p>Поставщик проверяет вещь. {money}</p>;
  if (r.status === 'refunded') return <p>Возвращаем тем же способом, которым вы платили{r.withDelivery ? '. В сумме и доставка заказа' : ''}.</p>;
  if (r.status === 'disputed') return <p>Поддержка разберётся с поставщиком и напишет вам на почту. {money}</p>;
  if (r.status === 'rejected') {
    return (
      <>
        <p>
          {r.final ? 'Решение поддержки' : 'Причина'}: {r.rejectReason}
        </p>
        {r.paidApart && <p>Возврат денег за эти вещи оформлен отдельно от этой заявки.</p>}
        {r.sendBack && (
          <p>
            {r.sendBackBySupport ? 'Вещь вернётся к вам: поддержка договорится об отправке и напишет вам.' : `${r.receivedAt ? 'Вещь у поставщика, он' : 'Когда вещь дойдёт до поставщика, он'} отправит её вам обратно.`}{' '}
            <SupportText subject={subject}>Если посылки нет, напишите в поддержку или ответьте на письмо об отказе.</SupportText>
          </p>
        )}
        {r.final && !r.paidApart && (
          <p>
            <SupportText subject={subject}>Это окончательное решение. Если появились новые факты, напишите в поддержку или ответьте на письмо об отказе.</SupportText>
          </p>
        )}
      </>
    );
  }
  return null;
}

/** Заявка на возврат в карточке отправления */
export function ReturnCard({ r, number, busy, error, call, onOpen }: { r: ReturnRow; number: string; busy: boolean; error: string | null; call: Call; onOpen: () => void }) {
  const [form, setForm] = useState<'sent' | 'appeal' | 'cancel' | null>(null);
  const [text, setText] = useState('');
  const path = `/orders/${number}/returns/${r.id}`;
  const pickup = r.method === 'pickup';
  const subject = `Возврат, заказ № ${number}`;
  // Ошибка на странице одна: от прошлого действия в новом окне она сбила бы с толку
  const open = (f: typeof form) => (onOpen(), setText(''), setForm(f));
  const submit = async (action: string, body: object) => (await call(`${path}/${action}`, body)) && setForm(null);
  return (
    <section className={o.returnCard} aria-label={`Возврат, ${formatRub(r.amount)}`}>
      <div className={o.returnHead}>
        <b>Возврат · {formatRub(r.amount)}</b>
        <span className={TONE[r.status] ?? o.statusWarn}>{r.status === 'approved' && pickup ? 'Согласован' : r.status === 'sent' && pickup ? 'Вещь у курьера' : RETURN_STATUS_LABEL[r.status]}</span>
      </div>
      <p>
        {RETURN_KIND_LABEL[r.kind]}: {r.items.map((i) => `${i.title}${i.qty > 1 ? ` × ${i.qty}` : ''}`).join(', ')}
      </p>
      <Next r={r} subject={subject} />
      <div className={o.returnActions}>
        {r.status === 'approved' && (
          <button type="button" className={o.link} onClick={() => open('sent')}>
            {pickup ? 'Курьер забрал вещь' : 'Вещь отправлена'}
          </button>
        )}
        {r.canAppeal && (
          <button type="button" className={o.link} onClick={() => open('appeal')}>
            Оспорить отказ
          </button>
        )}
        {r.canCancel && (
          <button type="button" className={o.link} onClick={() => open('cancel')}>
            Отменить возврат
          </button>
        )}
      </div>

      {form === 'sent' && (
        <Modal eyebrow="Возврат" title={pickup ? 'Курьер забрал вещь?' : 'Вещь отправлена'} onClose={() => setForm(null)}>
          {pickup ? (
            <p>Поставщик узнает, что вещь у курьера. Отменить возврат после этого нельзя.</p>
          ) : (
            <Field label="Трек-номер" hint="С ним поставщик увидит, где посылка. Если номера нет, оставьте пустым." value={text} onChange={(e) => setText(e.target.value)} maxLength={60} autoComplete="off" />
          )}
          {error && <Alert tone="error">{error}</Alert>}
          <div className={o.modalAction}>
            <Button disabled={busy} onClick={() => void submit('sent', { trackNo: text })}>
              {pickup ? 'Да, забрал' : 'Сохранить'}
            </Button>
          </div>
        </Modal>
      )}
      {form === 'appeal' && (
        <Modal eyebrow="Возврат" title="Оспорить отказ" onClose={() => setForm(null)}>
          <p className={o.muted} style={{ marginBottom: 12 }}>
            <SupportText subject={subject}>Заявку рассмотрит поддержка. Фото можно прислать ответом на письмо об отказе или в поддержку.</SupportText>
          </p>
          <Field label="Почему отказ неверный" value={text} onChange={(e) => setText(e.target.value)} placeholder="Вещь не ношена, бирка на месте" maxLength={500} />
          {error && <Alert tone="error">{error}</Alert>}
          <div className={o.modalAction}>
            <Button disabled={busy || text.trim().length < 3} onClick={() => void submit('appeal', { reason: text })}>
              Передать поддержке
            </Button>
          </div>
        </Modal>
      )}
      {form === 'cancel' && (
        <Modal eyebrow="Возврат" title="Отменить возврат?" onClose={() => setForm(null)}>
          <p style={{ marginBottom: 16 }}>Вещь останется у вас. Пока не вышел срок, заявку можно подать снова.</p>
          {error && <Alert tone="error">{error}</Alert>}
          <div className={o.actions}>
            <Button disabled={busy} onClick={() => void submit('cancel', {})}>
              Да, отменить
            </Button>
            <Button variant="outline" onClick={() => setForm(null)}>
              Не отменять
            </Button>
          </div>
        </Modal>
      )}
    </section>
  );
}

/** Новая заявка: причина решает, до какого дня можно вернуть вещь и кто платит за дорогу */
export function ReturnForm({ s, number, busy, error, call, onClose }: { s: Shipment; number: string; busy: boolean; error: string | null; call: Call; onClose: () => void }) {
  const until = s.returnUntil as NonNullable<OrderData['shipments'][number]['returnUntil']>;
  const left = s.items.filter((i) => i.qty > i.returnedQty);
  const fits = new Date(until.fit) > new Date();
  const [kind, setKind] = useState<ReturnKind | null>(null);
  // Вещь одна — выбирать не из чего
  const [qty, setQty] = useState<Record<string, number>>(left.length === 1 && left[0]!.qty - left[0]!.returnedQty === 1 ? { [left[0]!.id]: 1 } : {});
  const [reason, setReason] = useState('');
  const items = Object.entries(qty).flatMap(([itemId, n]) => (n > 0 ? [{ itemId, qty: n }] : []));
  const set = (i: Shipment['items'][number], by: number) => setQty({ ...qty, [i.id]: Math.max(0, Math.min(i.qty - i.returnedQty, (qty[i.id] ?? 0) + by)) });
  return (
    <Modal eyebrow={`Отправление ${s.no}`} title="Оформить возврат" onClose={onClose}>
      <fieldset className={o.choice}>
        <legend>Что случилось</legend>
        {(Object.keys(RETURN_KIND_LABEL) as ReturnKind[]).map((k) => (
          <label key={k}>
            <input type="radio" name="kind" value={k} checked={kind === k} disabled={k === 'fit' && !fits} onChange={() => setKind(k)} />
            <span>
              {RETURN_KIND_LABEL[k]}
              {k === 'fit' && <small>{fits ? `до ${dateRu(until.fit)} включительно` : `срок вышел ${dateRu(until.fit)}`}</small>}
            </span>
          </label>
        ))}
      </fieldset>
      <fieldset className={o.choice}>
        <legend>Что вернуть</legend>
        {left.map((i) => (
          <div key={i.id} className={o.addr} style={{ alignItems: 'center' }}>
            <span>
              {i.title}, {i.size} · {formatRub(i.price)}
            </span>
            <span className={o.qty}>
              <button type="button" aria-label={`Меньше: ${i.title}`} disabled={!qty[i.id]} onClick={() => set(i, -1)}>
                −
              </button>
              <span aria-live="polite">{qty[i.id] ?? 0}</span>
              <button type="button" aria-label={`Больше: ${i.title}`} disabled={(qty[i.id] ?? 0) >= i.qty - i.returnedQty} onClick={() => set(i, 1)}>
                +
              </button>
            </span>
          </div>
        ))}
      </fieldset>
      <Field
        label={kind && sellerFault(kind) ? 'Опишите, что не так' : 'Причина возврата'}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder={kind === 'defect' ? 'Разошёлся шов на рукаве' : kind === 'wrong' ? 'Пришёл размер S вместо M' : 'Не подошёл размер'}
        maxLength={500}
      />
      {kind && (
        <p className={o.muted} style={{ marginTop: 12 }}>
          {sellerFault(kind)
            ? 'Вернём цену вещи и доставку заказа. Дорогу обратно оплачивает поставщик.'
            : 'Вернём цену вещи. Доставка не возвращается, дорогу обратно оплачиваете вы. Сохраните товарный вид вещи.'}{' '}
          Деньги придут не позже чем через {RETURN_MONEY_DAYS} {plural(RETURN_MONEY_DAYS, 'день', 'дня', 'дней')}.
        </p>
      )}
      {error && <Alert tone="error">{error}</Alert>}
      <div className={o.modalAction}>
        <Button disabled={busy || !kind || !items.length || reason.trim().length < 3} onClick={async () => (await call(`/orders/${number}/shipments/${s.no}/return`, { kind, items, reason })) && onClose()}>
          Отправить заявку
        </Button>
      </div>
    </Modal>
  );
}
