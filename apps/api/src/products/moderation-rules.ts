import { MIN_PHOTOS, SUPPLIER_STATUS_LABEL } from '@aesculap/shared';
import type { ModerationStatus, Prisma, Product, SupplierStatus } from '@prisma/client';
import { config } from '../config';

/** Товар, который покупатели видели: правки его текста и фото идут через модератора */
export const LIVE: ModerationStatus[] = ['published', 'hidden'];
export const isLive = (p: Pick<Product, 'moderationStatus'>) => LIVE.includes(p.moderationStatus);

/** Снят модератором: publishedAt — признак того, что товар уже был на витрине, а с неё в «отклонён» ведёт только снятие */
export const takenDown = (p: Pick<Product, 'moderationStatus' | 'publishedAt'>) => p.moderationStatus === 'rejected' && p.publishedAt !== null;

/** Правка ждёт решения, только пока сам товар опубликован: у снятого модератором проверяется вся карточка */
export const PENDING_REVISION = { status: 'pending', product: { moderationStatus: { in: LIVE } } } satisfies Prisma.ProductRevisionWhereInput;

/** Отправлен на модерацию раньше before. Отправленные до появления submittedAt ждут с последней правки — так же считает дашборд */
export const sentBefore = (before: Date) => ({ OR: [{ submittedAt: { lt: before } }, { submittedAt: null, updatedAt: { lt: before } }] }) satisfies Prisma.ProductWhereInput;

/** Что нужно знать о карточке, чтобы принять решение и честно о нём написать */
export const CARD = {
  supplier: { select: { legalName: true, status: true, payoutStatus: true } },
  media: { select: { id: true, type: true, createdAt: true } },
  variants: { select: { available: true } },
} satisfies Prisma.ProductInclude;
export type Card = Prisma.ProductGetPayload<{ include: typeof CARD }>;

/** Какой модератор видел карточку. Новое фото не меняет сам товар, поэтому считаем и фото */
export const versionOf = (p: { updatedAt: Date; media: { createdAt: Date }[] }) => [p.updatedAt.getTime(), p.media.length, Math.max(0, ...p.media.map((m) => m.createdAt.getTime()))].join('.');

/** Чего не хватает карточке, чтобы показать её покупателю: без этого её не отправить на модерацию и не одобрить пачкой */
export type Gap = 'photos' | 'variants' | 'description';
export const photosIn = (media: { type: string }[]) => media.filter((m) => m.type === 'photo').length;
export function gapsOf(p: { photos: number; variants: unknown[]; description: string | null }): Gap[] {
  return [...(p.photos < MIN_PHOTOS ? (['photos'] as const) : []), ...(p.variants.length ? [] : (['variants'] as const)), ...(p.description?.trim() ? [] : (['description'] as const))];
}
const GAP_TEXT: Record<Gap, (photos: number) => string> = { photos: (n) => `Фото: ${n} из ${MIN_PHOTOS}`, variants: () => 'Нет вариантов', description: () => 'Нет описания' };
/** loading — фото ещё скачиваются из файла или фида */
export const gapTexts = (p: Parameters<typeof gapsOf>[0], loading = false) => [...gapsOf(p).map((g) => GAP_TEXT[g](p.photos)), ...(loading ? ['Фото ещё загружаются'] : [])];

const WHO = { Он: 'появится', Товар: 'появится', Они: 'появятся' };

/**
 * Почему одобренного ещё нет на витрине — условия те же, что у visibleWhere, но словами для поставщика. null — покупатель его видит.
 * hidden — правка ждала у товара, который поставщик сам снял с витрины.
 */
export function notShown(who: keyof typeof WHO, p: { supplier: { status: SupplierStatus; payoutStatus: string }; stocked: boolean; hidden?: boolean }): string | null {
  const when = (what: string) => `${who} ${WHO[who]} на витрине, когда ${what}.`;
  if (p.hidden) return 'Сам товар снят с витрины.';
  if (p.supplier.status === 'paused') return when('продажи возобновятся');
  if (p.supplier.status !== 'active') return `Покупатели пока не видят ваших товаров: статус кабинета — «${SUPPLIER_STATUS_LABEL[p.supplier.status]}».`;
  if (config.storefrontRequirePayouts && p.supplier.payoutStatus !== 'active') return when('вы подключите выплаты');
  return p.stocked ? null : when('пополнится остаток');
}
