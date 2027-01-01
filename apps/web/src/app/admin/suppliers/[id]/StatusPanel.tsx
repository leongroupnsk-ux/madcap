'use client';

import { SUPPLIER_STATUS_LABEL, dateTimeRu, formatRub, plural, type SupplierStatusId } from '@aesculap/shared';
import { useEffect, useState, type ReactNode } from 'react';
import { Badge } from '@/components/admin/Badge';
import s from '@/components/admin/admin.module.css';
import { Alert, Button, Field, Modal } from '@/components/ui';
import { api, isApiError } from '@/lib/api';
import type { Card, Impact } from '../types';
import c from './suppliers.module.css';

type Target = Exclude<SupplierStatusId, 'pending'>;
type Move = { to: Target; button: string; title: string; ownerOnly: boolean };
/** Какие решения возможны из каждого статуса; блокировку и её снятие принимает владелец площадки */
const MOVES: Record<SupplierStatusId, Move[]> = {
  pending: [{ to: 'active', button: 'Открыть кабинет и продажи', title: 'Открыть кабинет и продажи?', ownerOnly: true }],
  active: [
    { to: 'paused', button: 'Приостановить', title: 'Приостановить продажи?', ownerOnly: false },
    { to: 'blocked', button: 'Заблокировать', title: 'Заблокировать поставщика?', ownerOnly: true },
  ],
  paused: [
    { to: 'active', button: 'Возобновить продажи', title: 'Возобновить продажи?', ownerOnly: false },
    { to: 'blocked', button: 'Заблокировать', title: 'Заблокировать поставщика?', ownerOnly: true },
  ],
  blocked: [
    { to: 'active', button: 'Разблокировать и вернуть продажи', title: 'Разблокировать и вернуть продажи?', ownerOnly: true },
    { to: 'paused', button: 'Открыть только кабинет', title: 'Открыть кабинет без продаж?', ownerOnly: true },
  ],
};

const MEANS: Record<SupplierStatusId, string> = {
  pending: 'Кабинет закрыт, товаров на витрине нет.',
  active: 'Кабинет открыт, опубликованные товары продаются.',
  paused: 'Товары скрыты с витрины. Кабинет открыт: текущие заказы поставщик отправляет как обычно.',
  blocked: 'Кабинет и API закрыты, товары скрыты с витрины, деньги по реестру удержаны.',
};

export function StatusPanel({ card, onChange, said }: { card: Card; onChange: (c: Card) => void; said: ReactNode }) {
  const [move, setMove] = useState<Move | null>(null);
  const moves = MOVES[card.status].filter((m) => (m.ownerOnly ? card.can.terms : card.can.pause));
  return (
    <section className={s.panel} aria-labelledby="sup-status">
      <h2 id="sup-status">Статус</h2>
      <Badge status={card.status}>{SUPPLIER_STATUS_LABEL[card.status]}</Badge>
      <p className={s.muted} style={{ margin: '10px 0 0' }}>
        {MEANS[card.status]}
      </p>
      {card.status === 'active' && card.hiddenByPayouts && <p className={s.neg} style={{ margin: '10px 0 0' }}>Товары скрыты с витрины: выплаты не подключены.</p>}
      {card.statusReason && (
        <p style={{ margin: '10px 0 0', overflowWrap: 'anywhere' }}>
          Причина: {card.statusReason}
          {card.statusAt && <span className={s.muted}> · {dateTimeRu(card.statusAt)}</span>}
        </p>
      )}
      {moves.length > 0 && (
        <div className={s.actions} style={{ marginTop: 16 }}>
          {moves.map((m) => (
            <Button key={m.to} variant="outline" onClick={() => setMove(m)}>
              {m.button}
            </Button>
          ))}
        </div>
      )}
      {said}
      {move && (
        <StatusModal
          card={card}
          move={move}
          onClose={() => setMove(null)}
          onDone={(next) => {
            setMove(null);
            onChange(next);
          }}
        />
      )}
    </section>
  );
}

const goods = (n: number) => `${n} ${plural(n, 'товар', 'товара', 'товаров')}`;
const orders = (n: number) => `${n} ${plural(n, 'заказ', 'заказа', 'заказов')}`;
const parcels = (n: number) => `${n} ${plural(n, 'отправление', 'отправления', 'отправлений')}`;
const claims = (n: number) => `${n} ${plural(n, 'заявка', 'заявки', 'заявок')}`;

/** Что будет с каждой частью дел поставщика: [чего и сколько, что произойдёт] */
function effects(from: SupplierStatusId, to: Target, i: Impact): [string, string][] {
  const fresh = `Оплачены, ждут подтверждения: ${parcels(i.fresh.count)}${i.fresh.count ? ` на ${formatRub(i.fresh.sum)}` : ''}`;
  const money = `К выплате по реестру: ${formatRub(i.registry)}`;
  if (to === 'blocked') {
    return [
      [`На витрине: ${goods(i.onSale)}`, 'Пропадут сразу. Кабинет и API закроются, фиды остановятся.'],
      [`Не оплачены: ${orders(i.unpaid)}`, 'Отменятся целиком, вместе с товарами других поставщиков в них.'],
      [fresh, 'Отменятся сами, деньги вернутся покупателям.'],
      [`Подтверждены, но не сданы в СДЭК: ${parcels(i.toShip)}`, 'Сами не отменятся. Они будут в заказах «Требуют внимания»: отмените отправление или верните поставщику доступ.'],
      [`В пути: ${parcels(i.onTheWay)}`, 'Доедут до покупателей, статусы обновляются как обычно.'],
      [`Открытые возвраты: ${claims(i.returns)}`, `Решать их будет поддержка${i.requested ? `, сейчас ответа ждут ${i.requested}` : ''}.`],
      ...(i.toSendBack ? [[`В возврате отказано, вещь у поставщика: ${claims(i.toSendBack)}`, 'Если он ещё не отправил её покупателю, договариваться будет поддержка: ей уйдёт письмо.'] as [string, string]] : []),
      [money, `Удержим. Чтобы выплатить, переведите поставщика в «Приостановлен».${i.formed ? ` В неоплаченных реестрах ещё ${formatRub(i.formed)}: файл для банка по ним больше не скачать. Если платёжки ещё не ушли в банк, отмените реестр и сформируйте заново.` : ''}`],
    ];
  }
  const shown: [string, string] = i.hiddenByPayouts
    ? ['Товары на витрине не появятся', 'Выплаты не подключены. Товары вернутся, когда вы подключите выплаты.']
    : [`Появятся на витрине: ${goods(i.ready)}`, 'Опубликованные и в наличии.'];
  const back: [string, string][] = from === 'blocked'
    ? [
        ['Кабинет и API откроются', 'Пока они были закрыты, остатки и цены не обновлялись: поставщик должен их проверить. Отменённые заказы не восстановятся.'],
        [`Подтверждены, но не сданы в СДЭК: ${parcels(i.toShip)}`, 'Поставщик сможет их отправить.'],
        [`Открытые возвраты: ${claims(i.returns)}`, 'Поставщик снова сможет ответить на те, что ещё не решены.'],
        [money, 'Войдут в следующий реестр, если реквизиты проверены.'],
      ]
    : [];
  if (to === 'active') return [shown, ...back];
  return [
    from === 'blocked' ? ['Товары останутся скрыты', 'Продажи можно возобновить позже.'] : [`На витрине: ${goods(i.onSale)}`, 'Пропадут сразу, новых заказов не будет.'],
    ...(back.length
      ? back
      : ([
          [`Не оплачены: ${orders(i.unpaid)}`, 'Покупатели ещё могут оплатить, поставщик их отправит.'],
          [fresh, 'Поставщик подтверждает и отправляет как обычно.'],
          [`Подтверждены, но не сданы в СДЭК: ${parcels(i.toShip)}`, 'Поставщик отправляет как обычно.'],
          [`В пути: ${parcels(i.onTheWay)}`, 'Доедут до покупателей как обычно.'],
          [`Открытые возвраты: ${claims(i.returns)}`, 'Идут как обычно.'],
          [money, 'Выплачиваем как обычно.'],
        ] as [string, string][])),
  ];
}

function StatusModal({ card, move, onClose, onDone }: { card: Card; move: Move; onClose: () => void; onDone: (c: Card) => void }) {
  const [impact, setImpact] = useState<Impact | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [reasonError, setReasonError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const load = () => api<Impact>(`/admin/suppliers/${card.id}/impact`).then((x) => (setImpact(x), setError(null))).catch((e) => setError(isApiError(e) ? e.message : 'Не удалось посчитать, что затронет решение.'));
  useEffect(() => void load(), [card.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const needReason = move.to !== 'active';
  return (
    <Modal eyebrow={card.legalName} title={move.title} onClose={onClose}>
      <form
        noValidate
        className={c.form}
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          setReasonError(undefined);
          setBusy(true);
          try {
            onDone(await api<Card>(`/admin/suppliers/${card.id}/status`, { from: card.status, to: move.to, reason: needReason ? reason : '' }));
          } catch (err) {
            if (isApiError(err) && err.errors?.reason) setReasonError(err.errors.reason);
            else setError(isApiError(err) ? err.message : 'Нет связи с сервером. Обновите страницу и проверьте статус.');
            setBusy(false);
          }
        }}
      >
        {error && <Alert tone="error" onRetry={impact ? undefined : load}>{error}</Alert>}
        {impact ? (
          <dl className={c.effects}>
            {effects(card.status, move.to, impact).map(([what, then]) => (
              <div key={what}>
                <dt>{what}</dt>
                <dd>{then}</dd>
              </div>
            ))}
          </dl>
        ) : (
          !error && <p className={s.muted}>Считаем, что затронет решение…</p>
        )}
        {needReason && <Field label="Причина" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} error={reasonError} hint="Её увидит поставщик" />}
        {impact && (
          <p className={impact.owners ? s.muted : s.neg} style={{ margin: 0 }}>
            {impact.owners ? 'Владельцам кабинета уйдёт письмо.' : 'У поставщика нет действующего владельца кабинета: письмо отправить некому.'}
          </p>
        )}
        <div className={s.actions}>
          {/* Решение — только когда видно, что оно затронет */}
          <Button type="submit" disabled={busy || !impact}>
            {busy ? 'Сохраняем…' : move.button}
          </Button>
          <Button type="button" variant="outline" onClick={onClose}>
            Отмена
          </Button>
        </div>
      </form>
    </Modal>
  );
}
