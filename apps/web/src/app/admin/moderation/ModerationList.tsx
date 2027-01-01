'use client';

import { MODERATION_SLA_HOURS, SUPPLIER_STATUS_LABEL, dateRu, formatRub, type ModerationTab, type SupplierStatusId } from '@aesculap/shared';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { BatchOutcome, type BatchResult } from '@/components/BatchOutcome';
import { Badge } from '@/components/admin/Badge';
import { ReasonModal, TakedownModal } from '@/components/admin/ReasonModal';
import { Waiting } from '@/components/admin/Waiting';
import s from '@/components/admin/admin.module.css';
import { Alert, Button, Chip, Modal } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { useListParams } from '@/lib/useListParams';
import m from './moderation.module.css';

type Item = {
  id: string; productId: string; slug: string; status: string; onSite: boolean; title: string; brand: string; category: string; gender: string; premium: boolean;
  priceFrom: number | null; priceTo: number | null; oldPrice: number | null; colors: string[]; sizes: string; stock: number; fabric: string | null; intro: string | null;
  photos: { url: string | null; isNew: boolean }[]; videos: number; supplier: { id: string; name: string; status: SupplierStatusId; payouts: boolean };
  missing: string[]; notes: string[]; past: Past | null; since: string; version?: string; changes: { field: string; before: string; after: string }[];
};
export type Past = { takedown: boolean; reason: string; at: string };
type List = { counts: Record<ModerationTab, number>; suppliers: { id: string; name: string; count: number }[]; total: number; page: number; pages: number; items: Item[] };

const TABS: [ModerationTab, string, string][] = [
  ['new', 'Новые', 'Новых товаров нет.'],
  ['revisions', 'Правки', 'Правок на проверке нет.'],
  ['live', 'На витрине', 'Опубликованных товаров нет.'],
];

/** За что товар уже возвращали поставщику: при повторной отправке это главное, что надо проверить */
export const pastText = (p: Past) => `${p.takedown ? 'Был снят с витрины' : 'Был отклонён'} ${dateRu(p.at)}: ${p.reason}`;

/** Очередь модерации: всё для решения видно в списке, решают пачкой до ста товаров */
export function ModerationList() {
  const { params, setParam, q, setQ } = useListParams();
  const query = params.toString();
  const tab = TABS.find(([id]) => id === params.get('tab'))?.[0] ?? 'new';
  const [data, setData] = useState<(List & { query: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [ask, setAsk] = useState<'approve' | 'reject' | 'takedown' | null>(null);
  const [outcome, setOutcome] = useState<(BatchResult & { verb: string }) | null>(null);
  const [turn, setTurn] = useState(0);
  const result = useRef<HTMLDivElement>(null);
  const all = useRef<HTMLInputElement>(null);

  useEffect(() => setOutcome(null), [query]);
  useEffect(() => {
    let stale = false;
    setSelected(new Set());
    setError(null);
    api<List>(`/admin/moderation?${query}`)
      .then((d) => {
        if (stale) return;
        setData({ ...d, query });
      })
      .catch((e) => !stale && setError(errorText(e)));
    return () => {
      stale = true;
    };
  }, [query, turn]);
  // Кнопка, открывшая окно, исчезла вместе с выбором — фокус переходит на итог
  useEffect(() => {
    if (outcome) result.current?.focus();
  }, [outcome]);

  // Пока грузится другая вкладка, прежние строки не показываем: кнопки внизу уже про неё
  const items = data?.query === query ? data.items : null;
  const chosen = items?.filter((i) => selected.has(i.id)) ?? [];
  const incomplete = chosen.filter((i) => i.missing.length).length;
  useEffect(() => {
    if (all.current) all.current.indeterminate = chosen.length > 0 && chosen.length < (items?.length ?? 0);
  });

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const finish = (verb: string, r: BatchResult) => {
    setAsk(null);
    setOutcome({ verb, ...r });
    setTurn((n) => n + 1);
  };
  const decide = async (decision: 'approve' | 'reject', reason?: string) =>
    finish(
      decision === 'approve' ? 'Опубликовано' : 'Отклонено',
      await api<BatchResult>('/admin/moderation/batch', { kind: tab === 'revisions' ? 'revision' : 'product', decision, items: chosen.map(({ id, version }) => ({ id, version })), reason }),
    );

  return (
    <>
      <div className={s.head}>
        <div>
          <div className="eyebrow">Админка</div>
          <h1>Модерация{data ? ` · ${data.counts.new + data.counts.revisions}` : ''}</h1>
        </div>
      </div>
      <div className={s.chips} role="group" aria-label="Что показать">
        {TABS.map(([id, label]) => (
          <Chip key={id} active={tab === id} onClick={() => setParam('tab', id === 'new' ? '' : id)}>
            {label}
            {data ? ` · ${data.counts[id]}` : ''}
          </Chip>
        ))}
      </div>
      <div className={s.filters}>
        <input className={s.input} style={{ flex: '1 1 320px' }} type="search" placeholder="Название, артикул или ссылка на товар" aria-label="Поиск: название, артикул или ссылка на товар" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className={s.input} style={{ maxWidth: 320 }} aria-label="Поставщик" value={params.get('supplierId') ?? ''} onChange={(e) => setParam('supplierId', e.target.value)}>
          <option value="">Все поставщики</option>
          {data?.suppliers.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name} · {x.count}
            </option>
          ))}
        </select>
        {tab !== 'live' && (
          <select className={s.input} aria-label="Сколько ждёт" value={params.get('wait') ?? ''} onChange={(e) => setParam('wait', e.target.value)}>
            <option value="">Ждут любое время</option>
            <option value={MODERATION_SLA_HOURS}>Ждут больше {MODERATION_SLA_HOURS} ч</option>
          </select>
        )}
      </div>

      {error && <Alert tone="error" onRetry={() => setTurn((n) => n + 1)}>{error}</Alert>}
      {outcome && (
        <div ref={result} tabIndex={-1} className={m.outcome}>
          <BatchOutcome {...outcome} />
        </div>
      )}

      {items && items.length > 0 && (
        <label className={m.all}>
          <input ref={all} type="checkbox" checked={chosen.length === items.length} onChange={() => setSelected(new Set(chosen.length === items.length ? [] : items.map((i) => i.id)))} />
          Выбрать все на странице
          {data!.total > items.length && <span className={s.muted}>({items.length} из {data!.total})</span>}
        </label>
      )}
      {!items && !error && <p className={s.muted}>Загружаем…</p>}
      {items && !items.length && <div className={`${s.tableCard} ${s.empty}`}>{params.get('q') || params.get('supplierId') || params.get('wait') ? 'Ничего не нашлось — измените поиск или фильтры.' : TABS.find(([id]) => id === tab)![2]}</div>}

      <ul className={m.list}>
        {items?.map((i) => (
          <li key={i.id} className={`${m.row} ${selected.has(i.id) ? m.rowOn : ''}`}>
            <label className={m.pick}>
              <input type="checkbox" checked={selected.has(i.id)} onChange={() => toggle(i.id)} aria-label={`Выбрать ${i.title}`} />
            </label>
            <div className={m.main}>
              <h2 className={m.title}>
                <Link href={`/admin/moderation/${i.productId}${query && `?${query}`}`}>{i.title}</Link>
              </h2>
              <p className={s.muted}>{[i.brand, i.category, i.gender, i.premium && 'премиум'].filter(Boolean).join(' · ')}</p>
              {i.photos.length > 0 && (
                <div className={m.photos}>
                  {i.photos.map((ph, n) => (
                    <img key={n} src={ph.url ?? ''} alt="" loading="lazy" width={72} height={96} className={ph.isNew ? m.fresh : undefined} />
                  ))}
                </div>
              )}
              <p>
                <b>{i.priceFrom === null ? 'Цены нет' : i.priceFrom === i.priceTo ? formatRub(i.priceFrom) : `${formatRub(i.priceFrom)} – ${formatRub(i.priceTo!)}`}</b>
                {i.oldPrice && <span className={s.muted}> · до скидки {formatRub(i.oldPrice)}</span>}
                {[i.sizes && `размеры ${i.sizes}`, i.colors.join(', '), `остаток ${i.stock}`, i.videos && `видео: ${i.videos}`].filter(Boolean).map((text) => ` · ${text}`)}
              </p>
              {i.fabric && <p>Состав: {i.fabric}</p>}
              {i.changes.length > 0 && (
                <ul className={m.changes} aria-label="Что изменилось">
                  {i.changes.map((c) => (
                    <li key={c.field}>
                      {c.field}: {c.before && <span className={s.muted}>{c.before} → </span>}
                      <b>{c.after}</b>
                    </li>
                  ))}
                </ul>
              )}
              {i.intro && <p className={m.intro}>{i.intro}</p>}
              {i.missing.length > 0 && <p className={s.neg}>Не хватает: {i.missing.join(' · ')}</p>}
              {i.notes.length > 0 && <p className={s.muted}>{i.notes.join(' · ')}</p>}
              {i.past && <p className={s.neg}>{pastText(i.past)}</p>}
            </div>
            <div className={m.side}>
              <span>{i.supplier.name}</span>
              {i.supplier.status !== 'active' && <Badge status="hidden">{SUPPLIER_STATUS_LABEL[i.supplier.status]}</Badge>}
              {!i.supplier.payouts && <Badge status="hidden">Выплаты не подключены</Badge>}
              {tab === 'live' ? (
                <>
                  <span className={s.muted}>Опубликован {dateRu(i.since)}</span>
                  {i.status === 'hidden' && <Badge status="hidden" />}
                  {i.onSite && (
                    <a className={s.link} href={`/product/${i.slug}`} target="_blank" rel="noreferrer">
                      На сайте ↗
                    </a>
                  )}
                </>
              ) : (
                <span>
                  Ждёт <Waiting since={i.since} />
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>

      {data && items && data.pages > 1 && (
        <div className={s.filters} style={{ margin: '16px 0 0' }}>
          <Button variant="outline" disabled={data.page <= 1} onClick={() => setParam('page', String(data.page - 1))}>
            ← Назад
          </Button>
          <span className={s.muted}>
            Страница {data.page} из {data.pages}
          </span>
          <Button variant="outline" disabled={data.page >= data.pages} onClick={() => setParam('page', String(data.page + 1))}>
            Вперёд →
          </Button>
        </div>
      )}

      {chosen.length > 0 && (
        <div className={m.bar} role="group" aria-label="Решение по выбранным">
          <span role="status">Выбрано: {chosen.length}</span>
          {tab === 'live' ? (
            <Button onClick={() => setAsk('takedown')}>Снять с витрины</Button>
          ) : (
            <>
              <Button onClick={() => setAsk('approve')}>Опубликовать</Button>
              <Button variant="outline" onClick={() => setAsk('reject')}>
                Отклонить
              </Button>
            </>
          )}
        </div>
      )}

      {ask === 'approve' && <ApproveModal count={chosen.length} incomplete={incomplete} onSubmit={() => decide('approve')} onClose={() => setAsk(null)} />}
      {ask === 'reject' && <ReasonModal eyebrow="Модерация" title={`Отклонить: ${chosen.length}`} action="Отклонить" onSubmit={(reason) => decide('reject', reason)} onClose={() => setAsk(null)} />}
      {ask === 'takedown' && <TakedownModal ids={chosen.map((i) => i.productId)} title={`Снять с витрины: ${chosen.length}`} onDone={(r) => finish('Снято с витрины', r)} onClose={() => setAsk(null)} />}
    </>
  );
}

function ApproveModal({ count, incomplete, onSubmit, onClose }: { count: number; incomplete: number; onSubmit: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = count - incomplete;
  return (
    <Modal eyebrow="Модерация" title={`Опубликовать: ${ready}`} onClose={onClose}>
      <p className={s.muted} style={{ margin: '0 0 16px' }}>
        {ready > 0 && 'Поставщики получат уведомление. '}
        {incomplete > 0 && `Неполные карточки пропустим: ${incomplete}. Такую можно открыть и опубликовать отдельно.`}
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      <div className={s.actions} style={{ marginTop: 16 }}>
        <Button
          disabled={busy || !ready}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await onSubmit();
            } catch (e) {
              setError(errorText(e));
              setBusy(false);
            }
          }}
        >
          {busy ? 'Публикуем…' : 'Опубликовать'}
        </Button>
        <Button variant="outline" onClick={onClose}>
          Отмена
        </Button>
      </div>
    </Modal>
  );
}
