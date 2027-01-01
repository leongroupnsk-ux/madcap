'use client';

import type { ContentQuery } from '@aesculap/shared';
import { dateRu } from '@aesculap/shared/format';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Waiting } from '@/components/admin/Waiting';
import s from '@/components/admin/admin.module.css';
import { Alert, Chip } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { useListParams } from '@/lib/useListParams';

type Status = ContentQuery['status'];
type Item = { kind: 'article' | 'collection'; id: string; title: string; supplier: string; since: string };
type List = { counts: Record<Status, number>; total: number; items: Item[] };

const TABS: [Status, string][] = [
  ['pending', 'В очереди'],
  ['published', 'Опубликованы'],
];

/** Статьи и подборки: очередь и уже опубликованные — их тоже можно снять */
export function ContentList() {
  const { params, setParam, q, setQ } = useListParams();
  const query = params.toString();
  const status = TABS.find(([id]) => id === params.get('status'))?.[0] ?? 'pending';
  const [data, setData] = useState<(List & { query: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(0);

  useEffect(() => {
    let stale = false;
    setError(null);
    api<List>(`/admin/content?${query}`)
      .then((d) => {
        if (stale) return;
        setData({ ...d, query });
      })
      .catch((e) => !stale && setError(errorText(e)));
    return () => {
      stale = true;
    };
  }, [query, again]);
  const items = data?.query === query ? data.items : null;

  return (
    <>
      <div className={s.head}>
        <div>
          <div className="eyebrow">Админка</div>
          <h1>Модерация контента{data ? ` · ${data.counts.pending}` : ''}</h1>
        </div>
      </div>
      <div className={s.chips} role="group" aria-label="Что показать">
        {TABS.map(([id, label]) => (
          <Chip key={id} active={status === id} onClick={() => setParam('status', id === 'pending' ? '' : id)}>
            {label}
            {data ? ` · ${data.counts[id]}` : ''}
          </Chip>
        ))}
      </div>
      <div className={s.filters}>
        <input className={s.input} style={{ flex: '0 1 420px' }} type="search" placeholder="Название или ссылка на материал" aria-label="Поиск: название или ссылка на материал" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {error && <Alert tone="error" onRetry={() => setAgain((n) => n + 1)}>{error}</Alert>}
      {!items && !error && <p className={s.muted}>Загружаем…</p>}
      {items && !items.length && <div className={`${s.tableCard} ${s.empty}`}>{params.get('q') ? 'Ничего не нашлось.' : status === 'pending' ? 'Очередь пуста.' : 'Опубликованных материалов нет.'}</div>}
      {items && items.length > 0 && (
        <div className={s.tableCard}>
          <table className={s.table}>
            <thead>
              <tr>
                <th scope="col">Материал</th>
                <th scope="col">Автор</th>
                <th scope="col">Тип</th>
                <th scope="col">{status === 'pending' ? 'Ждёт' : 'Опубликован'}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id}>
                  <td>
                    <Link className={s.link} href={`/admin/content/${i.kind}/${i.id}${query && `?${query}`}`}>
                      {i.title}
                    </Link>
                  </td>
                  <td className={s.muted}>{i.supplier}</td>
                  <td>{i.kind === 'article' ? 'Статья' : 'Подборка'}</td>
                  <td>{status === 'pending' ? <Waiting since={i.since} /> : dateRu(i.since, { day: 'numeric', month: 'long', year: 'numeric' })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {items && data!.total > items.length && (
        <p className={s.muted}>
          Показаны последние {items.length} из {data!.total} — остальные найдёте поиском.
        </p>
      )}
    </>
  );
}
