'use client';

import { CAPSULE_SLOTS, plural } from '@aesculap/shared';
import { useState } from 'react';
import s from '@/components/admin/admin.module.css';
import { Alert, Button } from '@/components/ui';
import { api, isApiError } from '@/lib/api';

type Cell = { products: number; buyers: number; missing: number };
type Table = { slot: keyof typeof CAPSULE_SLOTS; gender: 'female' | 'male'; rows: { size: string; cells: Cell[] }[] };
type Gap = { slot: string; label: string; gender: string; size: string | null; height: string | null; colors: string[]; reason: 'none' | 'color' | 'height' | 'near'; buyers: number };
type Report = { buyers: number; withoutShoeSize: number; gapsTotal: number; gaps: Gap[]; columns: string[]; tables: Table[] };

const GENDER: Record<string, string> = { female: 'женский', male: 'мужской' };
const REASON: Record<Gap['reason'], string> = { none: 'нет в этом размере', color: 'есть, но не в цвете клиники', height: 'есть, но не на этот рост', near: 'есть только соседняя ростовка' };
const people = (n: number) => `${n} ${plural(n, 'покупатель', 'покупателя', 'покупателей')}`;

/** Чего не хватает каталогу для капсул: список по числу покупателей и таблица покрытия по размерам и ростовкам */
export function Coverage() {
  const [data, setData] = useState<Report | null>(null);
  const [open, setOpen] = useState('top-female');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      setData(await api<Report>('/admin/capsule/coverage'));
    } catch (e) {
      setError(isApiError(e) ? e.message : 'Нет связи с сервером');
    } finally {
      setBusy(false);
    }
  };
  const table = data?.tables.find((t) => `${t.slot}-${t.gender}` === open);
  const columns = table?.slot === 'shoes' ? ['Любой рост'] : (data?.columns ?? []);

  return (
    <section className={s.panel} style={{ marginTop: 16, minWidth: 0 }} aria-label="Чего не хватает каталогу">
      <h2>Чего не хватает каталогу</h2>
      <p className={s.muted} style={{ marginBottom: 10 }}>
        Анкеты покупателей против того, что есть в наличии сейчас. Привезли вещь — строка исчезнет.
      </p>
      <Button variant="outline" onClick={load} disabled={busy}>
        {busy ? 'Считаем…' : data ? 'Обновить' : 'Показать'}
      </Button>
      {error && <Alert tone="error">{error}</Alert>}
      {data && (
        <>
          <p style={{ margin: '14px 0' }}>
            Анкет: {data.buyers}. Без размера обуви: {data.withoutShoeSize}.
            {data.gapsTotal > data.gaps.length && ` Показаны первые ${data.gaps.length} строк из ${data.gapsTotal}.`}
          </p>
          {data.gaps.length === 0 ? (
            <p className={s.muted}>{data.buyers ? 'Каталог закрывает все анкеты.' : 'Анкет пока нет.'}</p>
          ) : (
            <div className={s.scroll} style={{ maxHeight: 420, overflow: 'auto' }} tabIndex={0} role="region" aria-label="Список недостающих вещей">
              <table className={s.table}>
                <thead>
                  <tr>
                    <th scope="col">Вещь</th>
                    <th scope="col">Пол</th>
                    <th scope="col">Размер</th>
                    <th scope="col">Рост</th>
                    <th scope="col">Цвет клиники</th>
                    <th scope="col">Причина</th>
                    <th scope="col">Кому не хватает</th>
                  </tr>
                </thead>
                <tbody>
                  {data.gaps.map((g) => (
                    <tr key={[g.slot, g.gender, g.size, g.height, g.colors, g.reason].join()}>
                      <td>{g.label}</td>
                      <td>{GENDER[g.gender] ?? g.gender}</td>
                      <td>{g.size ?? '—'}</td>
                      <td>{g.height ?? '—'}</td>
                      <td>{g.colors.join(', ') || '—'}</td>
                      <td>{REASON[g.reason]}</td>
                      <td>{people(g.buyers)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <h3 style={{ margin: '20px 0 8px' }}>Покрытие по размерам и ростовкам</h3>
          <label style={{ display: 'grid', gap: 4, maxWidth: 280 }}>
            <span className={s.muted}>Таблица</span>
            <select className={s.input} value={open} onChange={(e) => setOpen(e.target.value)}>
              {data.tables.map((t) => (
                <option key={`${t.slot}-${t.gender}`} value={`${t.slot}-${t.gender}`}>
                  {CAPSULE_SLOTS[t.slot]}, {GENDER[t.gender]}
                </option>
              ))}
            </select>
          </label>
          <p className={s.muted} style={{ margin: '8px 0' }}>
            В клетке — сколько товаров есть и скольким покупателям их не хватает.
          </p>
          {table && (
            <div className={s.scroll} style={{ overflow: 'auto' }} tabIndex={0} role="region" aria-label="Таблица покрытия">
              <table className={s.table}>
                <thead>
                  <tr>
                    <th scope="col">Размер</th>
                    {columns.map((c) => (
                      <th key={c} scope="col">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.rows.map((r) => (
                    <tr key={r.size}>
                      <th scope="row">{r.size}</th>
                      {r.cells.map((c, i) => (
                        <td key={columns[i]} style={c.missing ? { background: 'var(--c-sale-soft, #fbe9e4)' } : undefined}>
                          {c.products || '—'}
                          {c.missing > 0 && <div style={{ fontSize: 12 }}>не хватает {c.missing}</div>}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
