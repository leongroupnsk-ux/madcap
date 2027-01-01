'use client';

import { useEffect } from 'react';
import { reportClientError } from '@/lib/report-error';

const pill = { display: 'inline-flex', alignItems: 'center', minHeight: 44, padding: '0 22px', borderRadius: 999, border: '1px solid #123d32', font: '600 14px/1 system-ui, sans-serif', cursor: 'pointer', textDecoration: 'none' } as const;

/**
 * Сбой в самом корне сайта. Макет, его стили и шрифты сюда не доходят, поэтому вся страница — своя. Повтор — перезагрузкой:
 * перерисовать нечего, корень надо собрать заново.
 */
export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => reportClientError(error), [error]);
  return (
    <html lang="ru">
      <body style={{ margin: 0, background: '#f7f4ed', color: '#123d32', font: '400 16px/1.5 system-ui, sans-serif' }}>
        <title>Не получилось загрузить сайт</title>
        <main style={{ maxWidth: 560, margin: '0 auto', padding: '80px 20px', textAlign: 'center' }}>
          <img src="/design/brand/mark.svg" alt="" width={31} height={56} style={{ display: 'block', margin: '0 auto 28px' }} />
          <h1 style={{ font: '400 32px/1.15 Georgia, serif', margin: '0 0 16px' }}>Не получилось загрузить сайт</h1>
          <p style={{ margin: 0 }}>Он ненадолго перегружен или обновляется. Попробуйте ещё раз через минуту.</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, justifyContent: 'center', marginTop: 24 }}>
            <button type="button" style={{ ...pill, background: '#123d32', color: '#fff' }} onClick={() => location.reload()}>
              Попробовать ещё раз
            </button>
            <a href="/" style={{ ...pill, color: '#123d32' }}>
              На главную
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
