'use client';

import { MEMBER_ROLE_LABEL, SUPPLIER_STATUS_LABEL, VAT_CODES, dateRu, dateTimeRu, formatRub, percentRu, vatLabel } from '@aesculap/shared';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Badge } from '@/components/admin/Badge';
import { PayoutReview } from '@/components/admin/PayoutReview';
import { ResetCodeModal } from '@/components/admin/ResetCodeModal';
import s from '@/components/admin/admin.module.css';
import { Alert, Button, Field } from '@/components/ui';
import { api, errorText, isApiError } from '@/lib/api';
import { PAYOUT_LABEL, type Card } from '../types';
import { RequisitesModal, TermsModal } from './Forms';
import { StatusPanel } from './StatusPanel';
import c from './suppliers.module.css';

const day = (d: string) => dateRu(d, { day: 'numeric', month: 'long', year: 'numeric' });
/** Так же отвечает API на номер, которого нет; неверный номер для сотрудника — то же самое */
const NOT_FOUND = 'Поставщик не найден';
const INVITE = { none: 'почта не подтверждена', sent: 'приглашение отправлено', expired: 'приглашение истекло' } as const;

/** Карточка поставщика (ТЗ §8): кто это, на каких условиях работает, что с его заказами — и решения площадки */
export default function AdminSupplierPage() {
  const { id } = useParams<{ id: string }>();
  const [card, setCard] = useState<Card | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [said, setSaid] = useState<Said>(null);
  const [edit, setEdit] = useState<'terms' | 'requisites' | null>(null);
  const load = () => api<Card>(`/admin/suppliers/${id}`).then((x) => (setCard(x), setFailed(null))).catch((e) => setFailed(isApiError(e) && e.status === 400 ? NOT_FOUND : errorText(e)));
  useEffect(() => void load(), [id]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Сервер отвечает свежей карточкой: показываем её и говорим, что сделано, — в той панели, где нажали: карточка длинная */
  const saved = (at: Place, text: string) => (next: Card) => {
    setCard(next);
    setEdit(null);
    setSaid({ at, tone: 'success', text });
  };
  const run = (at: Place) => async (fn: () => Promise<Card>, text: string) => {
    setSaid(null);
    try {
      saved(at, text)(await fn());
      return true;
    } catch (e) {
      setSaid({ at, tone: 'error', text: isApiError(e) ? (e.errors ? Object.values(e.errors)[0]! : e.message) : 'Нет связи с сервером. Обновите страницу.' });
      return false;
    }
  };
  const tell = (at: Place) =>
    said?.at === at && (
      <div style={{ marginTop: 16 }}>
        <Alert tone={said.tone}>{said.text}</Alert>
      </div>
    );

  return (
    <>
      <div className={s.head}>
        <div>
          <div className="eyebrow">
            <Link href="/admin/suppliers">Поставщики</Link>
          </div>
          <h1 style={{ overflowWrap: 'anywhere' }}>{card?.legalName ?? 'Поставщик'}</h1>
          {card && (
            <p className={s.lead}>
              ИНН {card.inn} · на площадке с {day(card.createdAt)}
              {card.appliedAt && ` · заявка от ${day(card.appliedAt)}`}
            </p>
          )}
        </div>
        {card && <Badge status={card.status}>{SUPPLIER_STATUS_LABEL[card.status]}</Badge>}
      </div>
      {failed && <Alert tone="error" onRetry={failed === NOT_FOUND ? undefined : load}>{failed}</Alert>}
      {card && (
        <div className={s.detail}>
          <div className={s.detailSide}>
            <Now card={card} />
            <section className={s.panel} aria-labelledby="sup-requisites">
              <div className={s.head}>
                <h2 id="sup-requisites" style={{ margin: 0 }}>
                  Реквизиты и контакты
                </h2>
                {card.can.terms && (
                  <Button variant="outline" onClick={() => setEdit('requisites')}>
                    Изменить
                  </Button>
                )}
              </div>
              <Rows
                rows={[
                  ['Юрлицо', card.legalName],
                  ['ИНН', card.inn],
                  ['КПП', card.kpp || (card.inn.length === 12 ? 'нет: это ИП' : 'не указан')],
                  ['Контактное лицо', card.contact.name || 'не указано'],
                  ['Телефон', card.contact.phone ? <a href={`tel:${card.contact.phone}`}>{card.contact.phone}</a> : 'не указан'],
                  ['Email', card.contact.email ? <a href={`mailto:${card.contact.email}`}>{card.contact.email}</a> : 'не указан'],
                ]}
              />
              {tell('requisites')}
            </section>
            {card.payout && <Payout key={card.payout.request?.id} card={card} payout={card.payout} run={run('payout')} stale={(text) => load().then(() => setSaid({ at: 'payout', tone: 'error', text }))} said={tell('payout')} />}
            <Members card={card} run={run('members')} done={(text) => saved('members', text)} said={tell('members')} />
            {card.history && (
              <section className={s.panel} aria-labelledby="sup-history">
                <h2 id="sup-history">История</h2>
                {card.history.length ? (
                  <ul className={c.list}>
                    {card.history.map((h) => (
                      <li key={h.id}>
                        <b>{h.title}</b>
                        {h.text && <div>{h.text}</div>}
                        <div className={s.muted}>
                          {dateTimeRu(h.at)} · {h.actor}
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={s.muted}>Изменений пока не было.</p>
                )}
              </section>
            )}
          </div>
          <div className={s.detailSide}>
            <StatusPanel card={card} onChange={saved('status', 'Статус изменён')} said={tell('status')} />
            <section className={s.panel} aria-labelledby="sup-terms">
              <h2 id="sup-terms">Условия</h2>
              <Rows
                rows={[
                  ['Комиссия', percentRu(card.terms.commissionBp)],
                  ['НДС в чеках', vatLabel(card.terms.vatCode)],
                ]}
              />
              {!VAT_CODES.includes(card.terms.vatCode) && (
                <p className={s.neg} style={{ margin: '10px 0 0' }}>
                  Такой ставки больше нет. {card.can.terms ? 'Уточните ставку у поставщика и выберите действующую.' : 'Сообщите владельцу площадки.'}
                </p>
              )}
              {card.can.terms && (
                <Button variant="outline" style={{ marginTop: 16 }} onClick={() => setEdit('terms')}>
                  Изменить условия
                </Button>
              )}
              {tell('terms')}
            </section>
            <section className={s.panel} aria-labelledby="sup-warehouse">
              <h2 id="sup-warehouse">Склад</h2>
              <Rows
                rows={[
                  ['Отгрузка', card.warehouse.address || 'не указан'],
                  ['Код города СДЭК', card.warehouse.cityCode ?? 'не указан'],
                  ['Пункт сдачи', card.warehouse.shipmentPoint || 'не указан'],
                  ['Срок отгрузки', `${card.warehouse.shipDays} дн.`],
                  ['Возвраты', card.warehouse.returnAddress || 'на адрес склада'],
                ]}
              />
              <p className={s.muted} style={{ margin: '10px 0 0' }}>
                Склад поставщик меняет в своём кабинете.
              </p>
            </section>
            <section className={s.panel} aria-labelledby="sup-catalog">
              <h2 id="sup-catalog">Загрузка товаров</h2>
              <Rows
                rows={[
                  ['YML-фид', card.catalog.feed ?? 'не подключён'],
                  ...(card.catalog.feed
                    ? ([
                        ['Обновление', card.catalog.feedPaused ? 'приостановлено' : card.catalog.feedFailures ? `не удалось, попыток: ${card.catalog.feedFailures}` : 'по расписанию'],
                        ['Последнее', card.catalog.feedAt ? dateTimeRu(card.catalog.feedAt) : 'ещё не было'],
                      ] as [string, string][])
                    : []),
                  ['Ключи API', card.catalog.apiKeys || 'нет'],
                ]}
              />
            </section>
          </div>
        </div>
      )}
      {card && edit === 'terms' && <TermsModal card={card} onClose={() => setEdit(null)} onDone={saved('terms', 'Условия сохранены')} />}
      {card && edit === 'requisites' && <RequisitesModal card={card} onClose={() => setEdit(null)} onDone={saved('requisites', 'Реквизиты сохранены')} />}
    </>
  );
}

const Rows = ({ rows }: { rows: [string, React.ReactNode][] }) => (
  <div className={`${s.kv} ${c.kv}`}>
    {rows.map(([label, value]) => (
      <div key={label}>
        <span>{label}</span>
        <b>{value}</b>
      </div>
    ))}
  </div>
);

/** Что у поставщика сейчас; число — ссылка туда, где с этим работают, если раздел роли открыт */
function Now({ card }: { card: Card }) {
  const n = card.counters;
  const orders = card.can.orders ? `/admin/orders?supplier=${card.id}` : null;
  const stats: { label: string; value: number; href: string | null; alarm?: boolean }[] = [
    { label: 'На витрине', value: n.onSale, href: null },
    { label: 'Опубликовано', value: n.published, href: null },
    { label: 'На модерации', value: n.moderation, href: null },
    { label: 'Отправления в работе', value: n.inWork, href: orders },
    { label: 'Просрочены', value: n.overdue, href: orders && `${orders}&status=problem`, alarm: true },
    { label: 'Возвраты ждут поставщика', value: n.returns, href: orders, alarm: true },
  ];
  return (
    <section className={s.panel} aria-labelledby="sup-now">
      <div className={s.head}>
        <h2 id="sup-now" style={{ margin: 0 }}>
          Сейчас
        </h2>
        {orders && (
          <Link href={orders} className={s.link}>
            Все заказы поставщика →
          </Link>
        )}
      </div>
      <dl className={c.stats}>
        {stats.map((x) => (
          <div key={x.label}>
            <dt>{x.label}</dt>
            <dd className={x.alarm && x.value ? s.neg : undefined}>
              {x.href && x.value ? (
                <Link href={x.href} aria-label={`${x.label}: ${x.value}, открыть заказы`}>
                  {x.value}
                </Link>
              ) : (
                x.value
              )}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

type Place = 'requisites' | 'payout' | 'members' | 'status' | 'terms';
type Said = { at: Place; tone: 'error' | 'success'; text: string } | null;
type Run = (fn: () => Promise<Card>, text: string) => Promise<boolean>;

function Payout({ card, payout, run, stale, said }: { card: Card; payout: NonNullable<Card['payout']>; run: Run; stale: (text: string) => void; said: React.ReactNode }) {
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState(false);
  const { details: d, request } = payout;
  const fresh = () => api<Card>(`/admin/suppliers/${card.id}`);
  return (
    <section className={s.panel} aria-labelledby="sup-payout">
      <div className={s.head}>
        <h2 id="sup-payout" style={{ margin: 0 }}>
          Выплаты
        </h2>
        <Link href="/admin/payouts" className={s.link}>
          Все выплаты →
        </Link>
      </div>
      <Rows
        rows={[
          ['Состояние', PAYOUT_LABEL[card.payoutStatus]],
          ['Получатель', d ? `${d.legalName}, ИНН ${d.inn}` : request ? 'проверенных реквизитов нет' : 'реквизиты не заполнены'],
          ...(d ? ([['Счёт', `${d.account}, БИК ${d.bik}`]] as [string, string][]) : []),
          ...(payout.requestedAt ? ([['Эти реквизиты прислали', dateTimeRu(payout.requestedAt)]] as [string, string][]) : []),
          ['ID получателя ЮKassa', payout.accountId ?? 'не указан'],
          ['Продажи за 30 дней, за вычетом возвратов', formatRub(payout.month.goods)],
          ['Комиссия за 30 дней', formatRub(payout.month.commission)],
          ['Поставщику за 30 дней', formatRub(payout.month.transferred)],
        ]}
      />
      {request && (
        <div style={{ display: 'grid', gap: 12, marginTop: 16, overflowWrap: 'anywhere' }}>
          <p className={s.neg} style={{ margin: 0 }}>
            {d ? `Реквизиты меняются: пока платим на прежний счёт ${d.account}.` : 'Реквизиты на проверке: до решения выплат нет.'} Новый счёт {request.account}, заявка от {dateTimeRu(request.sentAt)}.
          </p>
          {card.can.terms ? (
            <div>
              <Button onClick={() => setReview(true)}>Проверить реквизиты</Button>
            </div>
          ) : (
            <p className={s.muted} style={{ margin: 0 }}>
              Решение принимает владелец площадки.
            </p>
          )}
        </div>
      )}
      {review && request && (
        <PayoutReview
          supplier={{ legalName: card.legalName, phone: card.contact.phone, accountId: payout.accountId, details: d }}
          request={request}
          onDone={(text) => (setReview(false), void run(fresh, text))}
          onStale={(text) => (setReview(false), stale(text))}
          onClose={() => setReview(false)}
        />
      )}
      {card.can.terms && !request && (
        <form
          className={c.form}
          style={{ marginTop: 16 }}
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            const ok = await run(async () => {
              await api(`/admin/payouts/${card.id}/activate`, { accountId });
              return fresh();
            }, 'Выплаты подключены');
            if (ok) setAccountId('');
            setBusy(false);
          }}
        >
          <Field
            label={payout.accountId ? 'Новый ID получателя ЮKassa' : 'ID получателя ЮKassa'}
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            maxLength={64}
            hint="После подключения товары появятся на витрине, если поставщик работает"
          />
          <div>
            <Button type="submit" variant="outline" disabled={busy || accountId.trim().length < 3}>
              {busy ? 'Подключаем…' : 'Подключить выплаты'}
            </Button>
          </div>
        </form>
      )}
      {said}
    </section>
  );
}

function Members({ card, run, done, said }: { card: Card; run: Run; done: (text: string) => (next: Card) => void; said: React.ReactNode }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [reset, setReset] = useState<Card['members'][number] | null>(null);
  return (
    <section className={s.panel} aria-labelledby="sup-members">
      <h2 id="sup-members">Сотрудники кабинета</h2>
      {!card.members.some((m) => m.role === 'owner' && !m.blocked) && (
        <p className={s.neg} style={{ margin: '0 0 14px' }}>
          Действующего владельца кабинета нет: письма о статусе, условиях и деньгах отправлять некому.
        </p>
      )}
      <ul className={c.list}>
        {card.members.map((m) => (
          <li key={m.userId} className={c.row}>
            <div>
              {card.can.users ? (
                <Link href={`/admin/users?q=${encodeURIComponent(m.email)}`} className={s.link}>
                  {m.email}
                </Link>
              ) : (
                <b>{m.email}</b>
              )}
              <div className={s.muted}>
                {MEMBER_ROLE_LABEL[m.role]}
                {m.invite ? ` · ${INVITE[m.invite]}` : ` · вход по коду ${m.twoFactor ? 'включён' : 'выключен'}`}
                {m.lastActiveAt && ` · был(а) ${day(m.lastActiveAt)}`}
              </div>
              {m.blocked && <div className={s.neg}>Заблокирован на площадке{m.blockReason ? `: ${m.blockReason}` : ''}</div>}
            </div>
            {m.invite && !m.blocked && card.status !== 'blocked' && (
              <Button
                variant="outline"
                disabled={busy === m.userId}
                aria-label={`Отправить приглашение ещё раз: ${m.email}`}
                onClick={async () => {
                  setBusy(m.userId);
                  await run(() => api<Card>(`/admin/suppliers/${card.id}/members/${m.userId}/invite`, {}), `Приглашение отправлено: ${m.email}`);
                  setBusy(null);
                }}
              >
                Отправить приглашение ещё раз
              </Button>
            )}
            {m.canResetCode && (
              <Button variant="outline" aria-label={`Сбросить код входа: ${m.email}`} onClick={() => setReset(m)}>
                Сбросить код входа
              </Button>
            )}
          </li>
        ))}
      </ul>
      {said}
      {reset && (
        <ResetCodeModal<Card>
          path={`/admin/suppliers/${card.id}/members/${reset.userId}/reset-code`}
          email={reset.email}
          onClose={() => setReset(null)}
          onDone={(next) => {
            setReset(null);
            done(`Код входа сброшен: ${reset.email}`)(next);
          }}
        />
      )}
    </section>
  );
}
