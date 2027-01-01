import { pageData } from '@/lib/server-api';
import { Review, type Details } from './Review';

export const metadata = { title: 'Проверка товара' };

export default async function ReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Review d={await pageData<Details>(`/admin/moderation/products/${id}`)} />;
}
