import type { Metadata } from 'next';
import { ContentEditor, type ContentItem } from '@/app/supplier/(cabinet)/content/ContentEditor';
import { pageData } from '@/lib/server-api';

export const metadata: Metadata = { title: 'Статья редакции' };

const SPACE = { api: '/admin/editorial', page: '/admin/editorial', editorial: true };

export default async function EditorialEditPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (id === 'new') return <ContentEditor kind="article" space={SPACE} />;
  return <ContentEditor kind="article" initial={await pageData<ContentItem>(`/admin/editorial/articles/${id}`)} space={SPACE} />;
}
