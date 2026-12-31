'use client';

import { dateTimeRu, plural } from '@aesculap/shared/format';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/supplier/Badge';
import s from '@/components/supplier/cabinet.module.css';
import { FileIcon } from '@/components/supplier/FileIcon';
import Link from 'next/link';
import { Alert, Button } from '@/components/ui';
import { api, isApiError } from '@/lib/api';
import type { Dictionaries, ImportJob, Mapping } from '@/lib/types';
import { Mappings, UnknownValues } from './Matching';
import i from './import.module.css';

const RUNNING = new Set(['queued', 'checking', 'applying']);
const fmt = (d: string) => dateTimeRu(d, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export type FeedState = {
  url: string | null; everyHours: number; paused: boolean; pauseReason: 'manual' | 'errors' | null; pausedAt: string | null;
  failures: number; lastRunAt: string | null; nextRunAt: string | null;
};
const EVERY: [number, string][] = [[1, 'каждый час'], [6, 'каждые 6 часов'], [24, 'раз в сутки']];

const rowsText = (n: number) => `${n.toLocaleString('ru-RU')} ${plural(n, 'строка', 'строки', 'строк')}`;
const SUMMARY_SHOWN = 6;

type Props = {
  feedUrl: string | null; initialJobs: ImportJob[]; initialFeed: FeedState | null; owner: boolean;
  initialMappings: Mapping[]; categories: Dictionaries['categories']; colors: Dictionaries['colors'];
};

export function ImportScreen({ feedUrl, initialJobs, initialFeed, owner, initialMappings, categories, colors }: Props) {
  const [schedule, setSchedule] = useState<FeedState | null>(initialFeed);
  const [jobs, setJobs] = useState(initialJobs);
  // Сначала то, что ждёт решения (фид на паузе), иначе последний импорт — файл или синхронизация. Прежние паузы уже
  // неактуальны: после них пришёл новый фид
  const [current, setCurrent] = useState<ImportJob | null>(() => {
    const feedJob = initialJobs.find((j) => j.source === 'yml');
    return (feedUrl && feedJob?.status === 'checked' && feedJob.holdReason ? feedJob : initialJobs[0]) ?? null;
  });
  const [mappings, setMappings] = useState(initialMappings);
  const [allIssues, setAllIssues] = useState(false);
  const panel = useRef<HTMLHeadingElement>(null);
  const [feed, setFeed] = useState(feedUrl ?? '');
  const [savedFeed, setSavedFeed] = useState(feedUrl);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Растёт, когда поставщик открыл другой импорт или запустил новый: опрос, начатый раньше, вернул бы прежнее
  const turn = useRef(0);

  const refresh = useCallback(async () => {
    const at = turn.current;
    const [list, full] = await Promise.all([api<ImportJob[]>('/supplier/import'), current && api<ImportJob>(`/supplier/import/${current.id}`)]);
    void api<FeedState>('/supplier/import/feed').then(setSchedule, () => undefined);
    if (at !== turn.current) return;
    setJobs(list);
    if (full) setCurrent(full);
  }, [current]);

  // Пока задача в работе — опрашиваем раз в 2 секунды.
  const running = jobs.some((j) => RUNNING.has(j.status)) || (current && RUNNING.has(current.status));
  useEffect(() => {
    if (!running) return;
    // Связь пропала на миг — следующий опрос всё покажет
    const t = setInterval(() => void refresh().catch(() => undefined), 2000);
    return () => clearInterval(t);
  }, [running, refresh]);
  // В списке импорты без подробностей: открытому дочитываем сводку и незнакомые значения
  useEffect(() => {
    if (current && !current.summary) void api<ImportJob>(`/supplier/import/${current.id}`).then((full) => setCurrent((c) => (c?.id === full.id ? full : c)), () => undefined);
  }, [current]);

  const open = (id: string) =>
    act('open', async () => {
      const job = await api<ImportJob>(`/supplier/import/${id}`);
      turn.current++;
      setAllIssues(false);
      setCurrent(job);
      panel.current?.focus();
      panel.current?.scrollIntoView({ block: 'start' });
    });
  const show = (job: ImportJob) => {
    turn.current++;
    setAllIssues(false);
    setCurrent(job);
    setJobs((list) => [job, ...list.filter((j) => j.id !== job.id)]);
  };
  const apply = (id: string) =>
    act('apply', async () => {
      const job = await api<ImportJob>(`/supplier/import/${id}/apply`, {});
      turn.current++;
      setCurrent(job);
    });
  const sync = () => act('sync', async () => show(await api<ImportJob>('/supplier/import/feed/sync', {})));

  async function act(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(isApiError(e) ? (e.errors ? Object.values(e.errors)[0] : e.message) : 'Нет связи с сервером');
    } finally {
      setBusy(null);
    }
  }

  const lastFeed = jobs.find((j) => j.source === 'yml');

  return (
    <>
      <div className={s.head}>
        <div>
          <div className="eyebrow">Каталог поставщика</div>
          <h1>Импорт товаров</h1>
          <p className={s.lead}>Три способа держать каталог актуальным — карточки, цены и остатки создаются и обновляются по SKU.</p>
        </div>
      </div>
      {error && (
        <div style={{ marginBottom: 16 }}>
          <Alert tone="error">{error}</Alert>
        </div>
      )}

      <div className={i.cards}>
        <section className={i.card}>
          <div className={i.cardTop}>
            <FileIcon />
          </div>
          <b className={i.cardTitle}>Файл по шаблону</b>
          <p className={i.cardText}>XLSX или CSV: строка = SKU (размер) + остаток + цена, фото — ссылками. Подойдёт и ваш прайс: колонки и размеры узнаем сами.</p>
          <div className={i.cardActions}>
            <button type="button" className={i.btn} disabled={!!busy} onClick={() => fileInput.current?.click()}>
              {busy === 'upload' ? 'Загружаем…' : 'Загрузить файл'}
            </button>
            <a href="/api/supplier/import/template.xlsx" className={i.textBtn}>
              Скачать шаблон
            </a>
          </div>
          <input
            ref={fileInput}
            type="file"
            accept=".xlsx,.csv"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              void act('upload', async () => {
                const form = new FormData();
                form.append('file', file);
                show(await api<ImportJob>('/supplier/import/file', form));
              });
            }}
          />
        </section>

        <section className={`${i.card} ${savedFeed ? i.cardActive : ''}`}>
          <div className={i.cardTop}>
            <FileIcon />
            {savedFeed && <span className={`${i.tag} ${i.tagOk}`}>Подключён</span>}
          </div>
          <b className={i.cardTitle}>Выгрузка из вашей системы</b>
          <p className={i.cardText}>YML-файл из 1С, МойСклад или inSales — по ссылке. Цены и остатки обновляются сами, новые товары уходят на модерацию.</p>
          <input className={i.url} value={feed} onChange={(e) => setFeed(e.target.value)} placeholder="https://shop.ru/export/yml_feed.xml" aria-label="Ссылка на YML-фид" />
          <div className={i.feedFoot}>
            <span className={`${i.sync} ${lastFeed && (lastFeed.status === 'failed' || lastFeed.errorRows > 0 || (lastFeed.holdReason && lastFeed.status === 'checked')) ? i.syncFail : lastFeed ? '' : i.syncNone}`}>
              {lastFeed ? `Последний синк: ${fmt(lastFeed.createdAt)} · ${lastFeed.status === 'failed' ? 'ошибка' : RUNNING.has(lastFeed.status) ? 'идёт' : lastFeed.holdReason && lastFeed.status === 'checked' ? (lastFeed.holdKind === 'replaced' ? 'на паузе' : 'фид неполный') : lastFeed.errorRows ? `${rowsText(lastFeed.errorRows)} с ошибками` : 'ок'}` : 'Синхронизаций ещё не было'}
            </span>
            {feed.trim() !== (savedFeed ?? '') ? (
              <button
                type="button"
                className={i.textBtn}
                disabled={!!busy}
                onClick={() =>
                  act('feed', async () => {
                    const url = feed.trim() || null;
                    const job = await api<ImportJob | null>('/supplier/import/feed', { url }, 'PUT');
                    setSavedFeed(url);
                    if (job) show(job);
                  })
                }
              >
                {feed.trim() ? 'Сохранить и синхронизировать' : 'Отключить фид'}
              </button>
            ) : (
              savedFeed && (
                <button
                  type="button"
                  className={i.textBtn}
                  disabled={!!busy}
                  onClick={sync}
                >
                  {busy === 'sync' ? 'Запускаем…' : 'Синхронизировать'}
                </button>
              )
            )}
          </div>
          {savedFeed && schedule && (
            <div className={i.schedule}>
              <label className={i.scheduleRow}>
                <span>Синк</span>
                <select
                  className={i.select}
                  value={schedule.everyHours}
                  disabled={!!busy}
                  onChange={(e) => {
                    const everyHours = Number(e.target.value);
                    void act('schedule', async () => setSchedule(await api<FeedState>('/supplier/import/feed/schedule', { everyHours, paused: schedule.paused }, 'PUT')));
                  }}
                >
                  {EVERY.map(([h, label]) => (
                    <option key={h} value={h}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <span className={`${i.scheduleNote} ${schedule.paused ? i.scheduleWarn : ''}`} role="status">
                {schedule.paused
                  ? schedule.pauseReason === 'errors'
                    ? `На паузе: ${schedule.failures} ошибки подряд. Исправьте фид и включите синк.`
                    : 'На паузе — по расписанию не синхронизируется.'
                  : schedule.nextRunAt
                    ? `Следующий синк ≈ ${fmt(schedule.nextRunAt)}${schedule.failures ? ` · ошибок подряд: ${schedule.failures} из 3` : ''}`
                    : ''}
              </span>
              <button
                type="button"
                className={i.textBtn}
                disabled={!!busy}
                onClick={() =>
                  act('pause', async () => setSchedule(await api<FeedState>('/supplier/import/feed/schedule', { everyHours: schedule.everyHours, paused: !schedule.paused }, 'PUT')))
                }
              >
                {schedule.paused ? 'Включить синк' : 'Поставить на паузу'}
              </button>
            </div>
          )}
        </section>

        <section className={i.card}>
          <div className={i.cardTop}>
            <FileIcon />
          </div>
          <b className={i.cardTitle}>API-интеграция</b>
          <p className={i.cardText}>Остатки и цены в реальном времени из вашей системы — пачками до 1000 SKU; заказы и их подтверждение.</p>
          <div className={i.cardActions}>
            <Link href="/supplier/api" className={i.textBtn}>
              Документация
            </Link>
            {owner && (
              <Link href="/supplier/settings#api-keys-title" className={i.textBtn}>
                Ключи API
              </Link>
            )}
          </div>
        </section>
      </div>

      {current && (
        <section className={`${s.panel} ${s.panelPad}`} style={{ marginTop: 32 }} aria-labelledby="job-title">
          <div className={i.lastHead}>
            <h2 id="job-title" ref={panel} tabIndex={-1}>
              {current.source === 'yml' ? `Синхронизация фида · ${fmt(current.createdAt)}` : `Импорт · ${current.fileName}`}
            </h2>
            <Badge status={current.holdReason && current.status === 'checked' ? 'pending' : current.status}>{current.status === 'checked' ? (current.holdReason ? 'На паузе' : 'Превью') : undefined}</Badge>
          </div>
          {current.status === 'failed' && (
            <div style={{ marginTop: 16 }}>
              <Alert tone="error">{current.failReason}</Alert>
            </div>
          )}
          {RUNNING.has(current.status) && (
            <p className={s.muted} style={{ marginTop: 16 }} role="status">
              {current.status === 'applying' ? 'Записываем товары…' : current.source === 'yml' ? 'Проверяем фид…' : 'Проверяем файл…'}
            </p>
          )}
          {current.status === 'checked' && current.holdReason && (
            <div className={i.hold} role="status">
              <b>{current.holdKind === 'replaced' ? 'Фид на паузе — товары не изменились' : 'Фид неполный — товары не изменились'}</b>
              <p>
                {current.holdReason} Цены и остатки на сайте прежние.{' '}
                {current.holdKind === 'replaced' ? 'Если товары те же, примените фид. Если другие — задайте им в выгрузке новые SKU, и он загрузится сам.' : 'Проверьте выгрузку: полный фид загрузится сам.'}
              </p>
              <div className={i.applyActions}>
                {savedFeed && (
                  <Button className={i.applyBtn} disabled={!!busy} onClick={sync}>
                    {busy === 'sync' ? 'Запускаем…' : 'Проверить снова'}
                  </Button>
                )}
                {savedFeed && current.id === lastFeed?.id && (
                  <button
                    type="button"
                    className={i.textBtn}
                    disabled={!!busy}
                    onClick={() =>
                      confirm(current.holdKind === 'replaced' ? 'Применить фид? Карточки на витрине получат цены и остатки товаров с теми же SKU.' : 'Применить неполный фид? Вещи, которых в нём нет, станут «нет в наличии».') &&
                      apply(current.id)
                    }
                  >
                    {current.holdKind === 'replaced' ? 'Это те же товары — применить' : 'Товаров действительно стало меньше — применить'}
                  </button>
                )}
              </div>
            </div>
          )}
          {(current.status === 'checked' || current.status === 'applied') && (
            <>
              <div className={i.counters}>
                <div className={i.counter}>
                  <b>{current.totalRows.toLocaleString('ru-RU')}</b>
                  {plural(current.totalRows, 'строка', 'строки', 'строк')} в {current.source === 'yml' ? 'фиде' : 'файле'}
                </div>
                <div className={`${i.counter} ${i.cNew}`}>
                  <b>{current.newProducts.toLocaleString('ru-RU')}</b>
                  {plural(current.newProducts, 'новая вещь', 'новые вещи', 'новых вещей')}
                </div>
                <div className={`${i.counter} ${i.cUpd}`}>
                  <b>{current.updates.toLocaleString('ru-RU')}</b>
                  {plural(current.updates, 'обновление', 'обновления', 'обновлений')} цены и остатка
                </div>
                <div className={`${i.counter} ${current.errorRows ? i.cErr : ''}`}>
                  <b>{current.errorRows.toLocaleString('ru-RU')}</b>
                  {plural(current.errorRows, 'строка', 'строки', 'строк')} с ошибками
                </div>
              </div>
              {(current.warningRows > 0 || current.skippedRows > 0) && (
                <p className={s.muted} style={{ marginTop: 12 }}>
                  {[current.warningRows > 0 && `С замечаниями — ${rowsText(current.warningRows)}: ${current.status === 'applied' ? 'загружены' : 'загрузим'}, но проверьте`, current.skippedRows > 0 && `Пропускаем — ${rowsText(current.skippedRows)}: вы решили не загружать эти категории`].filter(Boolean).join('. ')}.
                </p>
              )}

              {!!current.unknown?.length && (
                <UnknownValues
                  key={`${current.id}:${current.unknown.length}`}
                  job={current}
                  categories={categories}
                  colors={colors}
                  onSaved={(list, job) => {
                    setMappings(list);
                    if (job) show(job);
                  }}
                />
              )}

              {!!current.summary?.length && (
                <div className={i.errors}>
                  <h3 className={i.errorsTitle}>Что исправить</h3>
                  <ul className={i.issues}>
                    {current.summary.slice(0, allIssues ? undefined : SUMMARY_SHOWN).map((e, n) => (
                      <li key={n}>
                        <span className={e.level === 'error' ? i.errCount : i.warnCount}>{e.level === 'error' ? 'ошибка' : 'замечание'} · {e.count.toLocaleString('ru-RU')}</span>
                        <span>
                          <b>{e.label}</b>: {e.message}
                          {e.rows.length > 0 && (
                            <span className={i.rows}>
                              {' · '}
                              {current.source === 'yml' ? (e.count === 1 ? 'позиция' : 'позиции') : 'стр.'} {e.rows.join(', ')}
                              {e.count > e.rows.length && '…'}
                            </span>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {current.summary.length > SUMMARY_SHOWN && (
                    <button type="button" className={i.textBtn} style={{ justifySelf: 'start' }} aria-expanded={allIssues} onClick={() => setAllIssues(!allIssues)}>
                      {allIssues ? 'Свернуть' : `Показать все · ${current.summary.length}`}
                    </button>
                  )}
                </div>
              )}

              <div className={i.applyRow}>
                <span className={i.applyActions}>
                  {current.status === 'checked' && !current.holdReason && current.totalRows - current.errorRows - current.skippedRows > 0 && (
                    <Button className={i.applyBtn} disabled={!!busy} onClick={() => apply(current.id)}>
                      Применить {rowsText(current.totalRows - current.errorRows - current.skippedRows).replace('строка', 'строку')}
                    </Button>
                  )}
                  {(current.errorRows > 0 || current.warningRows > 0 || current.photoErrors > 0) && (
                    <a className={i.reportLink} href={`/api/supplier/import/${current.id}/errors.csv`}>
                      Скачать строки с ошибками
                    </a>
                  )}
                  <a className={i.textBtn} href={`/api/supplier/import/${current.id}/report.csv`}>
                    Отчёт по всем строкам
                  </a>
                </span>
                {current.newProducts > 0 && <span className={i.applyNote}>новые товары уйдут на модерацию · ~24 ч</span>}
              </div>
            </>
          )}
        </section>
      )}

      {mappings.length > 0 && <Mappings list={mappings} onChange={setMappings} />}

      <section className={`${s.panel} ${s.panelPad}`} style={{ marginTop: 32 }}>
        <h2>История импортов</h2>
        <div className={`${s.tableCard} ${s.tableCardSm}`} style={{ marginTop: 16 }}>
          <table className={`${s.table} ${i.history}`}>
            <thead>
              <tr>
                <th scope="col">Источник</th>
                <th scope="col">Дата</th>
                <th scope="col">Строк</th>
                <th scope="col">Результат</th>
                <th scope="col">Статус</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((j) => (
                <tr key={j.id}>
                  <td className={s.semi}>
                    <button type="button" className={i.openJob} aria-current={current?.id === j.id || undefined} onClick={() => open(j.id)}>
                      {j.source === 'yml' ? 'YML-фид · автосинк' : j.fileName}
                    </button>
                  </td>
                  <td className={i.dim}>{fmt(j.createdAt)}</td>
                  <td className={i.dim}>{j.totalRows ? j.totalRows.toLocaleString('ru-RU') : '—'}</td>
                  <td className={i.dim}>{j.status === 'failed' ? j.failReason : j.status === 'checked' ? (j.holdReason ? (j.holdKind === 'replaced' ? 'другие товары под прежними SKU' : 'фид неполный') : 'ждёт применения') : RUNNING.has(j.status) ? '…' : `${j.newProducts} новых · ${j.updates} обновлений${j.errorRows ? ` · ${j.errorRows} с ошибками` : ''}`}</td>
                  <td className={i.mono}>
                    <Badge status={j.holdReason && j.status === 'checked' ? 'pending' : j.status}>{j.status === 'checked' ? (j.holdReason ? 'На паузе' : 'Превью') : undefined}</Badge>
                  </td>
                </tr>
              ))}
              {!jobs.length && (
                <tr>
                  <td colSpan={5} className={s.muted}>
                    Импортов ещё не было.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
