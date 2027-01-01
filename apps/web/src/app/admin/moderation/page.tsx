import { Suspense } from 'react';
import { ModerationList } from './ModerationList';

export const metadata = { title: 'Модерация' };

export default function ModerationPage() {
  return (
    <Suspense>
      <ModerationList />
    </Suspense>
  );
}
