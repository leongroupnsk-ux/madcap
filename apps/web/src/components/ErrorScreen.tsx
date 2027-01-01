'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useTransition } from 'react';
import { EmptyArt } from '@/components/EmptyArt';
import { SupportHint } from '@/components/support/Support';
import { Button, ButtonLink } from '@/components/ui';
import { reportClientError } from '@/lib/report-error';

export type ErrorProps = { error: Error & { digest?: string }; reset: () => void };

const KEPT = 'Ответы с пройденных шагов сохранены, начинать заново не придётся.';
/**
 * Раздел узнаём по адресу, а не по месту error.tsx: сбой в самом макете раздела (кабинет и админка спрашивают в нём, кто
 * вошёл) показывает экран уровнем выше. Первый подходящий адрес и есть раздел.
 */
const PLACES: { at: RegExp; home: string; label: string; note?: string }[] = [
  { at: /^\/admin(\/|$)/, home: '/admin', label: 'На главную админки' },
  { at: /^\/supplier\/(apply|blocked|invite|login)(\/|$)/, home: '/suppliers', label: 'Поставщикам' },
  { at: /^\/supplier(\/|$)/, home: '/supplier', label: 'На главную кабинета' },
  { at: /^\/quiz(\/|$)/, home: '/quiz/1', label: 'К началу анкеты', note: KEPT },
  { at: /^\/premium\/(quiz|capsule)(\/|$)/, home: '/premium', label: 'К премиум-коллекции', note: KEPT },
];

/** Что написать, куда увести и как повторить: общее для экранов ошибок всех разделов */
export function useErrorScreen({ error, reset }: ErrorProps) {
  const router = useRouter();
  const path = usePathname();
  const [pending, start] = useTransition();
  useEffect(() => reportClientError(error), [error]);
  const place = PLACES.find((p) => p.at.test(path) && p.home !== path) ?? { home: '/', label: 'На главную', note: undefined };
  return {
    title: 'Не получилось загрузить страницу',
    text: `Сайт ненадолго перегружен или обновляется. Попробуйте ещё раз через минуту.${place.note ? ` ${place.note}` : ''}`,
    home: place.home,
    label: place.label,
    pending,
    // reset перерисовывает то, что уже есть, — новые данные приносит только refresh
    retry: () =>
      start(() => {
        router.refresh();
        reset();
      }),
  };
}

/**
 * Сбой при загрузке страницы — чаще всего API временно недоступен (перезапуск при выкладке, перегрузка).
 * Код ответа — 500, а не 404: поисковик зайдёт позже и не уберёт страницу из выдачи (lib/server-api.ts, pageMissing).
 */
export function ErrorScreen(props: ErrorProps) {
  const e = useErrorScreen(props);
  return (
    <section className="container" style={{ padding: '80px var(--gutter)', textAlign: 'center' }}>
      <EmptyArt name="error" size={180} centered />
      <div className="eyebrow">Временная ошибка</div>
      <h1 style={{ fontSize: 'clamp(32px, 5vw, 48px)', margin: '12px 0 16px' }}>{e.title}</h1>
      <p style={{ color: 'var(--c-text-muted)' }}>{e.text}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, justifyContent: 'center', marginTop: 24 }}>
        <Button type="button" disabled={e.pending} onClick={e.retry}>
          {e.pending ? 'Загружаем…' : 'Попробовать ещё раз'}
        </Button>
        <ButtonLink href={e.home} variant="outline">
          {e.label}
        </ButtonLink>
      </div>
      <SupportHint style={{ marginTop: 24 }}>Если не помогает, напишите в поддержку.</SupportHint>
    </section>
  );
}
