'use client';

import { COURIER_COMMENT_MAX, SHIPMENT_STATUS_LABEL } from '@aesculap/shared';
import { useEffect, useId, useState } from 'react';
import s from '@/components/admin/admin.module.css';
import { Alert, Button, Field, Modal } from '@/components/ui';
import { api } from '@/lib/api';
import type { Order, Place, Shipment } from './types';
import { useAction } from './useAction';

type Point = { code: string; address: string };
const ROOM = { flat: 'Кв./офис', entrance: 'Подъезд', floor: 'Этаж', intercom: 'Домофон' } as const;
const EMPTY: Place = { street: '', flat: '', entrance: '', floor: '', intercom: '', comment: '' };

/** Что нового сказал СДЭК */
const news = (was: Shipment, now: Shipment) => {
  if (!now.cdekUuid) return `Накладной в СДЭК больше нет${now.supplierContact.status === 'blocked' ? ', а поставщик заблокирован. Отмените отправление или верните поставщику доступ' : '. Поставщик уже знает, что её нужно оформить заново'}`;
  if (now.status !== was.status) return `Статус СДЭК обновлён: ${SHIPMENT_STATUS_LABEL[now.status]}`;
  return now.trackNo !== was.trackNo ? `Появился трек-номер ${now.trackNo}, посылка ещё не сдана` : 'Статус СДЭК не изменился';
};

/** Адрес, пока посылка у поставщика, и статус из СДЭК, не дожидаясь ежечасного опроса */
export function ParcelActions({ o, sh, onChange }: { o: Order; sh: Shipment; onChange: (o: Order) => void }) {
  const [open, setOpen] = useState(false);
  const { busy, said, errors, act, reset } = useAction(o.number, onChange);
  const path = `/shipments/${sh.no}`;
  // Пока окно было открыто, отправление могли отменить: причина отказа остаётся на экране
  if (!sh.canEditAddress && !sh.cdekUuid && !open && !said) return null;
  return (
    <div style={{ display: 'grid', gap: 10, marginTop: 8 }}>
      <div className={s.actions}>
        {sh.canEditAddress && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              reset();
              setOpen(true);
            }}
          >
            Изменить адрес
          </Button>
        )}
        {sh.cdekUuid && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void act(`${path}/refresh`, {}, (fresh) => news(sh, fresh.shipments.find((x) => x.no === sh.no)!))}
          >
            Обновить статус СДЭК
          </Button>
        )}
      </div>
      {!open && said && <Alert tone={said.tone}>{said.text}</Alert>}
      {open && (
        <EditAddress
          sh={sh}
          busy={busy}
          error={said?.tone === 'error' ? said.text : null}
          errors={errors}
          onClose={() => (reset(), setOpen(false))}
          onSave={async (body) => {
            if (await act(`${path}/address`, body, 'Адрес изменён, покупателю уйдёт письмо об этом', 'PUT')) setOpen(false);
          }}
        />
      )}
    </div>
  );
}

function EditAddress({ sh, busy, error, errors, onClose, onSave }: {
  sh: Shipment; busy: boolean; error: string | null; errors: Record<string, string>; onClose: () => void; onSave: (body: Partial<Place> & { pvzCode?: string }) => Promise<void>;
}) {
  const id = useId();
  const pvz = sh.deliveryType === 'pvz';
  const [place, setPlace] = useState<Place>(sh.place ?? EMPTY);
  const [code, setCode] = useState(sh.pvzCode ?? '');
  const [points, setPoints] = useState<Point[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!pvz) return;
    setFailed(false);
    api<Point[]>(`/delivery/points?cityCode=${sh.cityCode}`).then(setPoints).catch(() => setFailed(true));
  }, [pvz, sh.cityCode, attempt]);
  const was = sh.place ?? EMPTY;
  const changed = pvz ? code !== (sh.pvzCode ?? '') : (Object.keys(EMPTY) as (keyof Place)[]).some((k) => place[k].trim() !== was[k]);

  return (
    <Modal eyebrow={`Отправление ${sh.no}`} title="Адрес доставки" onClose={onClose}>
      <form
        noValidate
        style={{ display: 'grid', gap: 12 }}
        onSubmit={async (e) => {
          e.preventDefault();
          await onSave(pvz ? { pvzCode: code } : place);
        }}
      >
        <p className={s.muted} style={{ margin: 0 }}>
          Сейчас: {sh.address}. Город и способ доставки здесь не меняются: от них зависит цена. Если нужны другие, отмените отправление и попросите покупателя оформить новый заказ.
        </p>
        {pvz ? (
          <div style={{ display: 'grid', gap: 6 }}>
            <label htmlFor={`${id}-pvz`}>Пункт выдачи</label>
            {failed ? (
              <>
                <Alert tone="error">СДЭК не ответил, список пунктов не загрузился</Alert>
                <div>
                  <Button type="button" variant="outline" onClick={() => setAttempt((x) => x + 1)}>
                    Загрузить ещё раз
                  </Button>
                </div>
              </>
            ) : (
              <select id={`${id}-pvz`} className={s.input} style={{ width: '100%' }} disabled={!points} value={code} onChange={(e) => setCode(e.target.value)}>
                {!points && <option value={code}>Загружаем пункты…</option>}
                {points && !points.some((p) => p.code === code) && <option value={code}>{code ? `${code}: сейчас не принимает посылки` : '— выберите —'}</option>}
                {points?.map((p) => (
                  <option key={p.code} value={p.code}>
                    {p.address} ({p.code})
                  </option>
                ))}
              </select>
            )}
          </div>
        ) : (
          <>
            <Field label="Улица и дом" value={place.street} error={errors.street} maxLength={200} onChange={(e) => setPlace({ ...place, street: e.target.value })} />
            <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))' }}>
              {(Object.keys(ROOM) as (keyof typeof ROOM)[]).map((k) => (
                <Field key={k} label={ROOM[k]} value={place[k]} maxLength={20} onChange={(e) => setPlace({ ...place, [k]: e.target.value })} />
              ))}
            </div>
            <Field label="Комментарий курьеру" value={place.comment} error={errors.comment} maxLength={COURIER_COMMENT_MAX} onChange={(e) => setPlace({ ...place, comment: e.target.value })} />
          </>
        )}
        {error && <Alert tone="error">{error}</Alert>}
        <div>
          <Button type="submit" disabled={busy || !changed}>
            {busy ? 'Сохраняем…' : 'Сохранить адрес'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
