import type { Metadata } from 'next';
import { pageData } from '@/lib/server-api';
import { requireSupplier } from '@/lib/supplier-session';
import { ContentEditor, type ContentItem } from '../../ContentEditor';

export const metadata: Metadata = { title: 'Подборка' };

export default async function CollectionEditPage({ params }: { params: Promise<{ id: string }> }) {
  if (!(await requireSupplier())) return null;
  const { id } = await params;
  if (id === 'new') return <ContentEditor kind="collection" />;
  return <ContentEditor kind="collection" initial={await pageData<ContentItem>(`/supplier/content/collections/${id}`)} />;
}
