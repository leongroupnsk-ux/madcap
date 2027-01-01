import { Suspense } from 'react';
import { ContentList } from './ContentList';

export const metadata = { title: 'Модерация контента' };

export default function AdminContentPage() {
  return (
    <Suspense>
      <ContentList />
    </Suspense>
  );
}
