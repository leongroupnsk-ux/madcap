import { pageData } from '@/lib/server-api';
import { ContentReview, type Preview } from './ContentReview';

export const metadata = { title: 'Проверка материала' };

export default async function Page({ params }: { params: Promise<{ kind: string; id: string }> }) {
  const { kind, id } = await params;
  return <ContentReview d={await pageData<Preview>(`/admin/content/${kind}/${id}`)} />;
}
