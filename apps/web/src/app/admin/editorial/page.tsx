import { dateTimeRu } from '@aesculap/shared/format';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Badge } from '@/components/admin/Badge';
import s from '@/components/admin/admin.module.css';
import { ButtonLink } from '@/components/ui';
import { serverApi } from '@/lib/server-api';

export const metadata: Metadata = { title: 'Журнал редакции' };

type Row = { kind: 'article' | 'collection'; id: string; title: string; status: string; takenDown: boolean; rejectReason: string | null; products: number; updatedAt: string };
const STATUS: Record<string, string> = { draft: 'Черновик', published: 'Опубликовано', pending: 'На модерации', rejected: 'Отклонено' };

/** Материалы от имени площадки (ТЗ §8: «статьи редакции»): автор — площадка, публикация без модерации */
export default async function EditorialPage() {
  const rows = (await serverApi<Row[]>('/admin/editorial')).data ?? [];
  return (
    <>
      <div className={s.head}>
        <div>
          <div className="eyebrow">Админка</div>
          <h1>Журнал редакции</h1>
        </div>
        <div className={s.actions}>
          <ButtonLink href="/admin/editorial/collections/new" variant="outline">
            Новая подборка
          </ButtonLink>
          <ButtonLink href="/admin/editorial/articles/new">Новая статья</ButtonLink>
        </div>
      </div>
      <p className={s.muted} style={{ marginBottom: 12 }}>
        В журнале материалы редакции подписаны названием площадки. К ним можно привязать товары любых поставщиков.
      </p>
      <div className={s.tableCard}>
        <table className={s.table}>
          <thead>
            <tr>
              <th scope="col">Материал</th>
              <th scope="col">Тип</th>
              <th scope="col">Товаров</th>
              <th scope="col">Статус</th>
              <th scope="col">Изменён</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link className={s.link} href={`/admin/editorial/${r.kind === 'article' ? 'articles' : 'collections'}/${r.id}`}>
                    {r.title}
                  </Link>
                </td>
                <td>{r.kind === 'article' ? 'Статья' : 'Подборка'}</td>
                <td>{r.products}</td>
                <td>
                  <Badge status={r.status}>{r.takenDown ? 'Снято модератором' : STATUS[r.status]}</Badge>
                  {r.status === 'rejected' && r.rejectReason && <div className={s.muted}>Причина: {r.rejectReason}</div>}
                </td>
                <td className={s.muted}>{dateTimeRu(r.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <p className={s.empty}>Материалов редакции пока нет.</p>}
      </div>
    </>
  );
}
