'use client';

import { plural } from '@aesculap/shared/format';
import { HEIGHT_RANGES, ONE_SIZE, SIZES, normalizeSize, sizeExample } from '@aesculap/shared/sizes';
import { useId, useState } from 'react';
import s from '@/components/supplier/cabinet.module.css';
import { Alert, Button } from '@/components/ui';
import { api, isApiError } from '@/lib/api';
import type { Dictionaries, ImportJob, Mapping, MappingKind, SizeOf } from '@/lib/types';
import i from './import.module.css';

const KIND: Record<MappingKind, string> = { category: 'Категория', color: 'Цвет', size: 'Размер', height: 'Рост' };
const SIZE_OF: Record<NonNullable<SizeOf>, string> = { shoes: 'Размер обуви', accessory: 'Размер аксессуара', kids: 'Детский размер' };
const SIZE_HINT: Record<NonNullable<SizeOf> | 'clothes', string> = { clothes: 'L, 48 или 48–50', shoes: '38', accessory: '56–58 или L', kids: '116' };
const kindOf = (u: { kind: MappingKind; of?: SizeOf }) => (u.of ? SIZE_OF[u.of] : KIND[u.kind]);
const sizing = (of?: SizeOf) => ({ shoes: of === 'shoes', accessory: of === 'accessory', kids: of === 'kids' });
const SKIP = 'skip';
const NO_HEIGHT = 'none';
const PAGE = 12;
const errorText = (e: unknown) => (isApiError(e) ? e.message : 'Нет связи с сервером');

/**
 * Значения из файла поставщика, которых нет в справочнике площадки: один раз показать, что есть что, — и дальше
 * файлы и фид загружаются с этим соответствием. Сохранили — импорт сразу проверяется заново.
 */
export function UnknownValues({ job, categories, colors, onSaved }: { job: ImportJob; categories: Dictionaries['categories']; colors: Dictionaries['colors']; onSaved: (list: Mapping[], job: ImportJob | null) => void }) {
  const list = job.unknown ?? [];
  const [picked, setPicked] = useState<Record<string, string>>({});
  const hint = useId();
  const [shown, setShown] = useState(PAGE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tree = categories.filter((c) => !c.parentId).flatMap((p) => [p, ...categories.filter((c) => c.parentId === p.id)]);
  const id = (u: (typeof list)[number]) => `${u.kind}:${u.key}`;
  const ready = list.filter((u) => picked[id(u)]?.trim());

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const items = ready.map((u) => {
        const v = picked[id(u)].trim();
        const base = { kind: u.kind, of: u.of ?? null, label: u.label };
        if (u.kind === 'category') return v === SKIP ? { ...base, skip: true } : { ...base, categoryId: v };
        if (u.kind === 'color') return { ...base, colorId: v };
        return { ...base, value: v === NO_HEIGHT ? null : v };
      });
      const res = await api<{ mappings: Mapping[]; job: ImportJob | null }>('/supplier/import/mappings', { items, jobId: job.id }, 'PUT');
      onSaved(res.mappings, res.job);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={i.match} aria-labelledby="match-title">
      <h3 id="match-title" className={i.matchTitle}>
        Покажите, что есть что · {list.length}
      </h3>
      <p className={s.muted}>Этих значений нет в справочнике сайта. Выберите подходящее — запомним и для следующих файлов и синхронизаций.</p>
      <ul className={i.matchList}>
        {list.slice(0, shown).map((u, n) => {
          const label = `${kindOf(u)} «${u.label || 'не указано'}»`;
          const typed = u.kind === 'size' ? picked[id(u)]?.trim() : '';
          const size = typed ? normalizeSize(typed, sizing(u.of)) : null;
          const field = { className: i.matchField, value: picked[id(u)] ?? '', 'aria-label': `${label}: значение на сайте` };
          const pick = (v: string) => setPicked((p) => ({ ...p, [id(u)]: v }));
          return (
            <li key={id(u)}>
              <span className={i.matchFrom}>
                <small>{kindOf(u)}</small>
                <b>{u.label || 'не указано'}</b>
                <small>
                  {u.count.toLocaleString('ru-RU')} {plural(u.count, 'строка', 'строки', 'строк')}
                  {u.example && ` · ${u.example}`}
                </small>
              </span>
              <span aria-hidden className={i.matchArrow}>
                →
              </span>
              {u.kind === 'size' ? (
                <span className={i.matchSize}>
                  <input
                    {...field}
                    list={u.of === 'shoes' || u.of === 'kids' ? undefined : 'match-sizes'}
                    maxLength={40}
                    placeholder={SIZE_HINT[u.of ?? 'clothes']}
                    aria-invalid={Boolean(typed && !size)}
                    aria-describedby={typed ? `${hint}-${n}` : undefined}
                    onChange={(e) => pick(e.target.value)}
                  />
                  {typed && <small id={`${hint}-${n}`}>{size ? `На сайте: ${size.size}` : sizeExample(sizing(u.of))}</small>}
                </span>
              ) : (
                <select {...field} onChange={(e) => pick(e.target.value)}>
                  <option value="">Выберите</option>
                  {u.kind === 'category' && (
                    <>
                      {tree.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.parentId ? `— ${c.name}` : c.name}
                        </option>
                      ))}
                      <option value={SKIP}>Не загружать такие товары</option>
                    </>
                  )}
                  {u.kind === 'color' &&
                    colors.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  {u.kind === 'height' && (
                    <>
                      {HEIGHT_RANGES.map((h) => (
                        <option key={h}>{h}</option>
                      ))}
                      <option value={NO_HEIGHT}>На любой рост</option>
                    </>
                  )}
                </select>
              )}
            </li>
          );
        })}
      </ul>
      <datalist id="match-sizes">
        {[...SIZES, ONE_SIZE].map((x) => (
          <option key={x} value={x} />
        ))}
      </datalist>
      {error && <Alert tone="error">{error}</Alert>}
      <div className={i.applyActions}>
        <Button className={i.applyBtn} disabled={busy || !ready.length} onClick={save}>
          {busy ? 'Сохраняем…' : 'Сохранить и проверить снова'}
        </Button>
        {list.length > shown && (
          <button type="button" className={i.textBtn} onClick={() => setShown(shown + 50)}>
            Показать ещё {Math.min(50, list.length - shown)}
          </button>
        )}
      </div>
    </section>
  );
}

/** Сохранённые соответствия: посмотреть и убрать ошибочное */
export function Mappings({ list, onChange }: { list: Mapping[]; onChange: (list: Mapping[]) => void }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <details className={`${s.panel} ${s.panelPad} ${i.saved}`}>
      <summary>Ваши соответствия справочнику · {list.length}</summary>
      {error && <Alert tone="error">{error}</Alert>}
      <ul className={i.matchList}>
        {list.map((m) => (
          <li key={m.id}>
            <span className={i.matchFrom}>
              <small>{kindOf(m)}</small>
              <b>{m.label || 'не указано'}</b>
            </span>
            <span aria-hidden className={i.matchArrow}>
              →
            </span>
            <span className={i.savedTo}>
              {m.hex && <i aria-hidden className={i.dot} style={{ background: m.hex }} />}
              {m.skip ? 'не загружаем' : m.target}
              <button
                type="button"
                className={i.textBtn}
                aria-label={`Убрать соответствие: ${KIND[m.kind]} «${m.label || 'не указано'}»`}
                onClick={() => {
                  setError(null);
                  api<Mapping[]>(`/supplier/import/mappings/${m.id}`, undefined, 'DELETE').then(onChange, (e) => setError(errorText(e)));
                }}
              >
                Убрать
              </button>
            </span>
          </li>
        ))}
      </ul>
      <p className={s.muted}>Изменение сработает при следующем файле или синхронизации.</p>
    </details>
  );
}
