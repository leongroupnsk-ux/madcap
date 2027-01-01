'use client';

import { ErrorScreen, type ErrorProps } from '@/components/ErrorScreen';

/** Сбой в макете раздела и на страницах без своего макета: error.tsx самого раздела ошибок своего же макета не ловит */
export default function RootError(props: ErrorProps) {
  return (
    <main>
      <ErrorScreen {...props} />
    </main>
  );
}
