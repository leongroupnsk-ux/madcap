'use client';

import { dateRu } from '@aesculap/shared/format';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { ReasonModal } from '@/components/admin/ReasonModal';
import s from '@/components/admin/admin.module.css';
import j from '@/components/shop/journal.module.css';
import { BADGE_LABELS } from '@/components/supplier/Badge';
import { Alert, Button } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import type { Past } from '../../../moderation/ModerationList';

export type Preview = {
  kind: 'article' | 'collection'; id: string; slug: string; title: string; status: 'draft' | 'pending' | 'published' | 'rejected'; onSite: boolean; takenDown: boolean; rejectReason: string | null; past: Past | null;
  editorial: boolean; supplier: string; coverUrl: string | null;
  lead: string | null; body: string | null; description: string | null; products: { id: string; title: string; moderationStatus: string }[];
};

export function ContentReview({ d }: { d: Preview }) {
  const router = useRouter();
  // Список открыт с этими же фильтрами — к ним и возвращаемся
  const query = useSearchParams().toString();
  const back = `/admin/content${query && `?${query}`}`;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<'reject' | 'takedown' | null>(null);
  const act = async (action: 'approve' | 'reject' | 'takedown', body: object = {}) => {
    await api(`/admin/content/${d.kind}/${d.id}/${action}`, body);
    router.replace(back);
    router.refresh();
  };
  const note = d.status === 'rejected' ? `${d.takenDown ? 'Снято с публикации' : 'Отклонено'}. Причина: ${d.rejectReason}` : d.past && `${d.past.takedown ? 'Было снято с публикации' : 'Было отклонено'} ${dateRu(d.past.at)}: ${d.past.reason}`;
  return (
    <>
      <Link href={back} className={s.link}>
        ← К очереди
      </Link>
      <div className={s.head} style={{ marginTop: 12 }}>
        <div>
          <div className="eyebrow">
            {d.supplier} · {d.kind === 'article' ? 'статья' : 'подборка'}
          </div>
          <h1>{d.title}</h1>
        </div>
        {d.status === 'pending' && (
          <div className={s.actions}>
            <Button variant="outline" disabled={busy} onClick={() => setAsk('reject')}>
              Отклонить
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                setError(null);
                setBusy(true);
                act('approve').catch((e) => {
                  setError(errorText(e));
                  setBusy(false);
                });
              }}
            >
              Опубликовать
            </Button>
          </div>
        )}
        {d.status === 'published' && (
          <div className={s.actions}>
            {d.onSite && (
              <a className={s.link} href={`/${d.kind === 'article' ? 'journal' : 'collections'}/${d.slug}`} target="_blank" rel="noreferrer">
                На сайте ↗
              </a>
            )}
            <Button variant="outline" onClick={() => setAsk('takedown')}>
              Снять с публикации
            </Button>
          </div>
        )}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {note && (
        <div className={s.notice} style={{ marginBottom: 16 }}>
          {note}
        </div>
      )}
      <section className={s.panel}>
        <div className={j.article}>
          {d.coverUrl && <img src={d.coverUrl} alt="" className={j.articleCover} style={{ marginTop: 0 }} />}
          {(d.lead || d.description) && <p className={j.lead}>{d.lead ?? d.description}</p>}
          {d.body && <div className={j.body} dangerouslySetInnerHTML={{ __html: d.body }} />}
        </div>
      </section>
      <section className={s.panel} style={{ marginTop: 16 }}>
        <h2>Товары · {d.products.length}</h2>
        <ul>
          {d.products.map((p) => (
            <li key={p.id}>
              {p.title} <span className={s.muted}>({(BADGE_LABELS[p.moderationStatus] ?? p.moderationStatus).toLowerCase()})</span>
            </li>
          ))}
        </ul>
        <p className={s.muted}>На витрине покажутся только опубликованные товары в наличии.</p>
      </section>

      {ask && (
        <ReasonModal
          eyebrow={d.kind === 'article' ? 'Статья' : 'Подборка'}
          title={ask === 'reject' ? 'Отклонить материал' : 'Снять с публикации'}
          action={ask === 'reject' ? 'Отклонить' : 'Снять с публикации'}
          reasons={[]}
          reader={d.editorial ? 'редактор' : 'поставщик'}
          onSubmit={(reason) => act(ask, { reason })}
          onClose={() => setAsk(null)}
        >
          {ask === 'takedown' && (
            <p className={s.muted} style={{ margin: '0 0 16px' }}>
              Материал сразу пропадёт с сайта. {d.editorial ? 'Редактор сможет исправить его и опубликовать снова.' : 'Поставщик сможет исправить его и отправить снова.'}
            </p>
          )}
        </ReasonModal>
      )}
    </>
  );
}
