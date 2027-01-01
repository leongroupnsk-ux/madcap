'use client';

import Link from 'next/link';
import { useErrorScreen, type ErrorProps } from '@/components/ErrorScreen';
import { PremiumLogo } from '@/components/premium/PremiumLogo';
import s from '@/components/premium/premium.module.css';
import { SupportHint } from '@/components/support/Support';

/** Сбой в премиум-разделе: своя тёмная тема и кнопки, текст и повтор — общие (components/ErrorScreen.tsx) */
export default function PremiumError(props: ErrorProps) {
  const e = useErrorScreen(props);
  return (
    <div className={s.quizBg} style={{ minHeight: '100svh' }}>
      <header className={`${s.container} ${s.capHeader}`}>
        <PremiumLogo />
      </header>
      <div className={s.container}>
        <div className={s.emptyState}>
          <span className={s.eyebrow}>ВРЕМЕННАЯ ОШИБКА</span>
          <h1 className={s.title}>{e.title}</h1>
          <p className={s.lead}>{e.text}</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 24 }}>
            <button type="button" className={s.btn} disabled={e.pending} onClick={e.retry}>
              {e.pending ? 'загружаем…' : 'попробовать ещё раз'}
            </button>
            <Link href={e.home} className={s.monoLink}>
              {e.label}
            </Link>
          </div>
          <SupportHint className={s.lead} style={{ marginTop: 32 }}>
            Если не помогает, напишите в поддержку.
          </SupportHint>
        </div>
      </div>
    </div>
  );
}
