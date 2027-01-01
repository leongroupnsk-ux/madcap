'use client';

import { SUPPLIER_STATUS_LABEL, type SupplierStatusId } from '@aesculap/shared';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ReasonModal, TakedownModal } from '@/components/admin/ReasonModal';
import s from '@/components/admin/admin.module.css';
import { Alert, Button } from '@/components/ui';
import { api, errorText, isApiError } from '@/lib/api';
import type { Media } from '@/lib/types';
import { pastText, type Past } from '../ModerationList';

type Version = { title: string; brand: string; category: string; gender: string; fabric: string; treatment: string; washing: string; description: string; premium?: boolean; specialties: string[]; media: Media[] };
export type Details = {
  id: string; slug: string; status: 'draft' | 'pending' | 'published' | 'rejected' | 'hidden'; onSite: boolean; takenDown: boolean; rejectReason: string | null; version: string;
  supplier: { legalName: string; inn: string; status: SupplierStatusId; payouts: boolean }; missing: string[]; past: Past | null;
  live: Version; revision: (Version & { id: string; createdAt: string; removedMedia: Media[] }) | null;
  variants: { sku: string; size: string; heightRange: string | null; color: string; price: number; oldPrice: number | null; stock: number }[];
};

const FIELDS: [keyof Version, string][] = [
  ['title', 'Название'], ['brand', 'Бренд'], ['category', 'Категория'], ['gender', 'Пол'], ['fabric', 'Состав'],
  ['treatment', 'Обработка'], ['washing', 'Стирка'], ['description', 'Описание'], ['premium', 'Премиум-коллекция'],
];
const GENDER: Record<string, string> = { female: 'Женский', male: 'Мужской', unisex: 'Унисекс' };

const TILE = { width: 120, height: 160, objectFit: 'cover', borderRadius: 8 } as const;
const NEW = '3px solid var(--c-accent)';
/** Адрес ролика ещё сменится: он готовится или загружен до появления проверки, и до него не дошла очередь */
const moving = (m: Media) => m.type === 'video' && m.videoState !== 'ready' && m.videoState !== 'failed';
const VIDEO_NOTE = { processing: ', готовится', ready: '', failed: ', не обработано' };

const TITLE = { draft: 'Черновик', pending: 'Новый товар', published: 'Товар на витрине', hidden: 'Товар скрыт с витрины', rejected: 'Товар отклонён' };

export function Review({ d }: { d: Details }) {
  const router = useRouter();
  // Список открыт с этими же фильтрами — к ним и возвращаемся
  const query = useSearchParams().toString();
  const back = `/admin/moderation${query && `?${query}`}`;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<'reject' | 'takedown' | null>(null);
  const isRevision = Boolean(d.revision);
  const isLive = d.status === 'published' || d.status === 'hidden';
  const waits = isRevision || d.status === 'pending';
  const proposed = d.revision ?? d.live;
  const base = isRevision ? `/admin/moderation/revisions/${d.revision!.id}` : `/admin/moderation/products/${d.id}`;

  // Ролик преобразуется на сервере, и исходный файл после этого удаляется — спрашиваем новый адрес. Меняем только его: решение
  // модератор принимает о той карточке, которую прочитал
  const [fresh, setFresh] = useState<Media[]>([]);
  const media = proposed.media.map((m) => {
    const now = moving(m) && fresh.find((x) => x.id === m.id);
    return now ? { ...m, url: now.url, thumbUrl: now.thumbUrl, videoState: now.videoState } : m;
  });
  const preparing = media.some((m) => m.videoState === 'processing');
  const waiting = media.some(moving);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      api<Details>(`/admin/moderation/products/${d.id}`)
        .then((now) => setFresh((now.revision ?? now.live).media))
        .catch(() => undefined);
    }, 10_000);
    return () => clearInterval(timer);
  }, [d.id, waiting]);

  const leave = () => {
    router.replace(back);
    router.refresh();
  };
  const approve = async () => {
    setError(null);
    setBusy(true);
    try {
      await api(`${base}/approve`, isRevision ? {} : { version: d.version });
      leave();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
      // Поставщик успел изменить карточку — показываем новую
      if (isApiError(e) && e.status === 409) router.refresh();
    }
  };

  const notes = [
    d.status === 'rejected' && `Причина: ${d.rejectReason}`,
    isRevision && d.status === 'hidden' && 'Сейчас товар скрыт с витрины',
    waits && d.missing.length > 0 && `Не хватает: ${d.missing.join(' · ')}`,
    // У отклонённого и снятого причина уже показана выше
    d.past && d.status !== 'rejected' && pastText(d.past),
    d.supplier.status !== 'active' && `Статус поставщика: ${SUPPLIER_STATUS_LABEL[d.supplier.status]}`,
    !d.supplier.payouts && 'Выплаты не подключены',
  ].filter((text) => typeof text === 'string');

  const val = (v: Version, k: keyof Version) => (k === 'gender' ? GENDER[v.gender] : k === 'premium' ? (v.premium ? 'Да' : 'Нет') : (v[k] as string)) || '—';

  return (
    <>
      <Link href={back} className={s.link}>
        ← К очереди
      </Link>
      <div className={s.head} style={{ marginTop: 12 }}>
        <div>
          <div className="eyebrow">
            {d.supplier.legalName} · ИНН {d.supplier.inn}
          </div>
          <h1>{isRevision ? 'Правки опубликованного товара' : d.takenDown ? 'Товар снят модератором' : TITLE[d.status]}</h1>
        </div>
        <div className={s.actions}>
          {d.onSite && (
            <a className={s.link} href={`/product/${d.slug}`} target="_blank" rel="noreferrer">
              На сайте ↗
            </a>
          )}
          {isLive && (
            <Button variant="outline" disabled={busy} onClick={() => setAsk('takedown')}>
              Снять с витрины
            </Button>
          )}
          {waits && (
            <>
              <Button variant="outline" disabled={busy} onClick={() => setAsk('reject')}>
                {isRevision ? 'Отклонить правки' : 'Отклонить'}
              </Button>
              <Button disabled={busy} onClick={approve}>
                {isRevision ? 'Опубликовать правки' : 'Опубликовать'}
              </Button>
            </>
          )}
        </div>
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {notes.length > 0 && (
        <div className={s.notice} style={{ marginBottom: 16 }}>
          {notes.map((text) => (
            <div key={text}>{text}</div>
          ))}
        </div>
      )}

      <section className={s.panel}>
        <div className={s.scroll} tabIndex={0} role="region" aria-label="Описание товара, таблица">
          <table className={s.table}>
            <thead>
              <tr>
                <th scope="col">Поле</th>
                {isRevision && <th scope="col">На витрине</th>}
                <th scope="col">{isRevision ? 'Предлагается' : 'Значение'}</th>
              </tr>
            </thead>
            <tbody>
              {FIELDS.map(([k, label]) => {
                const changed = isRevision && val(d.live, k) !== val(proposed, k);
                return (
                  <tr key={k} style={changed ? { background: '#f9eeda' } : undefined}>
                    <td className={s.muted}>{label}</td>
                    {isRevision && <td>{val(d.live, k)}</td>}
                    <td>{val(proposed, k)}</td>
                  </tr>
                );
              })}
              <tr>
                <td className={s.muted}>Специальности</td>
                {isRevision && <td>{d.live.specialties.join(', ') || '—'}</td>}
                <td>{proposed.specialties.join(', ') || '—'}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className={s.panel} style={{ marginTop: 16 }}>
        <h2>Медиа</h2>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          {media.map((m, n) => (
            <a key={m.id} href={m.url} target="_blank" rel="noreferrer" style={{ position: 'relative' }}>
              {m.thumbUrl ? (
                <img src={m.thumbUrl} alt={`${m.type === 'video' ? 'Видео' : 'Фото'} ${n + 1}`} style={{ ...TILE, outline: m.approved ? undefined : NEW }} />
              ) : (
                // У ролика, который ещё готовится, кадра нет
                <span style={{ ...TILE, display: 'block', background: 'var(--c-surface-mint)', outline: m.approved ? undefined : NEW }} />
              )}
              {m.type === 'video' && <span style={{ position: 'absolute', left: 6, bottom: 6, background: '#fff', borderRadius: 6, padding: '2px 6px', fontSize: 11 }}>▶ видео{VIDEO_NOTE[m.videoState ?? 'ready']}</span>}
              {m.isMain && <span style={{ position: 'absolute', left: 6, top: 6, background: '#fff', borderRadius: 6, padding: '2px 6px', fontSize: 11 }}>главное</span>}
            </a>
          ))}
        </div>
        {d.revision && d.revision.removedMedia.length > 0 && <p className={s.muted}>Будут удалены: {d.revision.removedMedia.length} шт.</p>}
        <p className={s.muted}>Оранжевая рамка — новые файлы, ещё не проверенные.</p>
        {preparing && <p className={s.muted}>Видео ещё готовится для телефонов. По нажатию откроется исходный файл — его уже можно проверить. Если файл не открылся, обновите страницу: видео уже готово.</p>}
        {media.some((m) => m.videoState === 'failed') && <p className={s.muted}>Видео не удалось обработать: покупатели его не увидят, даже если товар одобрен.</p>}
      </section>

      <section className={s.panel} style={{ marginTop: 16 }}>
        <h2>Варианты · {d.variants.length}</h2>
        <div className={s.scroll} tabIndex={0} role="region" aria-label="Варианты, таблица">
          <table className={s.table}>
            <thead>
              <tr>
                <th scope="col">SKU</th>
                <th scope="col">Размер</th>
                <th scope="col">Цвет</th>
                <th scope="col">Цена</th>
                <th scope="col">Остаток</th>
              </tr>
            </thead>
            <tbody>
              {d.variants.map((v) => (
                <tr key={v.sku}>
                  <td>{v.sku}</td>
                  <td>
                    {v.size} {v.heightRange && `· ${v.heightRange}`}
                  </td>
                  <td>{v.color}</td>
                  <td>
                    {v.price.toLocaleString('ru-RU')} ₽ {v.oldPrice && <s className={s.muted}>{v.oldPrice.toLocaleString('ru-RU')} ₽</s>}
                  </td>
                  <td>{v.stock}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {ask === 'reject' && (
        <ReasonModal
          eyebrow="Модерация"
          title={isRevision ? 'Отклонить правки' : 'Отклонить товар'}
          action="Отклонить"
          onSubmit={async (reason) => {
            await api(`${base}/reject`, { reason });
            leave();
          }}
          onClose={() => setAsk(null)}
        />
      )}
      {ask === 'takedown' && (
        <TakedownModal
          ids={[d.id]}
          title="Снять товар с витрины"
          onDone={(r) => {
            if (r.done) return leave();
            setAsk(null);
            setError(r.skipped[0]!.reason);
          }}
          onClose={() => setAsk(null)}
        />
      )}
    </>
  );
}
