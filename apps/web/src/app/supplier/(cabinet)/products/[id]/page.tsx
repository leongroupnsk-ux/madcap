import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Alert } from '@/components/ui';
import { serverApi } from '@/lib/server-api';
import { requireSupplier } from '@/lib/supplier-session';
import type { Dictionaries, Product } from '@/lib/types';
import { ProductForm } from '../ProductForm';
import { SupplierReviews } from '../SupplierReviews';

export const metadata: Metadata = { title: 'Товар' };

export default async function EditProductPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ created?: string; submitted?: string }> }) {
  if (!(await requireSupplier())) return null;
  const { id } = await params;
  const { created, submitted } = await searchParams;
  const [dict, product] = await Promise.all([serverApi<Dictionaries>('/dictionaries'), serverApi<Product>(`/supplier/products/${id}`)]);
  if (!product.data) notFound();
  return (
    <>
      {(created || submitted) && (
        <div style={{ marginBottom: 16 }}>
          <Alert tone="success">{submitted ? 'Отправлено на модерацию — обычно до 24 часов' : 'Черновик сохранён. Для модерации нужны минимум 3 фото, описание и хотя бы один вариант.'}</Alert>
        </div>
      )}
      <ProductForm key={product.data.updatedAt} dict={dict.data!} initial={product.data} />
      <SupplierReviews productId={product.data.id} />
    </>
  );
}
