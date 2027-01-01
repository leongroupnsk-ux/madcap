import type { Metadata } from 'next';
import { Alert } from '@/components/ui';
import { pageData } from '@/lib/server-api';
import { requireSupplier } from '@/lib/supplier-session';
import type { Dictionaries, Product } from '@/lib/types';
import { ProductForm } from '../ProductForm';
import { SupplierReviews } from '../SupplierReviews';

export const metadata: Metadata = { title: 'Товар' };

export default async function EditProductPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ created?: string; submitted?: string }> }) {
  if (!(await requireSupplier())) return null;
  const { id } = await params;
  const { created, submitted } = await searchParams;
  const [dict, product] = await Promise.all([pageData<Dictionaries>('/dictionaries'), pageData<Product>(`/supplier/products/${id}`)]);
  return (
    <>
      {(created || submitted) && (
        <div style={{ marginBottom: 16 }}>
          <Alert tone="success">{submitted ? 'Отправлено на модерацию — обычно до 24 часов' : 'Черновик сохранён. Для модерации нужны минимум 3 фото, описание и хотя бы один вариант.'}</Alert>
        </div>
      )}
      <ProductForm key={product.updatedAt} dict={dict} initial={product} />
      <SupplierReviews productId={product.id} />
    </>
  );
}
