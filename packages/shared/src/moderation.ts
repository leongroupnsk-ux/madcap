import { rejectSchema } from './supplier.js';
import { z } from './zod.js';

/** Срок модерации — 24 часа от отправки до решения (ТЗ §8) */
export const MODERATION_SLA_HOURS = 24;
/** Сколько товаров на странице очереди и сколько решаем одним запросом */
export const MODERATION_PAGE = 100;

/** Частые причины: модератор выбирает и при желании дописывает, поставщик видит получившийся текст */
export const MODERATION_REASONS = ['Фото с водяными знаками', 'Фото не соответствует товару', 'Неверная категория', 'Нет состава или описания', 'Нарушение прав на бренд'];

/** Новые товары, правки опубликованных и сами опубликованные — каждые в своей вкладке */
export const MODERATION_TABS = ['new', 'revisions', 'live'] as const;
export type ModerationTab = (typeof MODERATION_TABS)[number];

export const moderationQuerySchema = z.object({
  tab: z.enum(MODERATION_TABS).default('new'),
  supplierId: z.string().uuid('Поставщик не найден').optional(),
  /** Ждут дольше стольких часов; 0 — любое время */
  wait: z.coerce.number().int().min(0).max(8760).default(0),
  /** Название, артикул или ссылка на страницу товара */
  q: z.string().trim().max(500).default(''),
  page: z.coerce.number().int().min(1).default(1),
});
export type ModerationQuery = z.infer<typeof moderationQuerySchema>;

const PER_BATCH = `За один раз — до ${MODERATION_PAGE} товаров`;

export const moderationBatchSchema = z
  .object({
    kind: z.enum(['product', 'revision']),
    decision: z.enum(['approve', 'reject']),
    /** version — какой модератор видел карточку. Правке не нужна: изменённая правка — это уже новая */
    items: z.array(z.object({ id: z.string().uuid(), version: z.string().max(60).optional() })).min(1, 'Ничего не выбрано').max(MODERATION_PAGE, PER_BATCH),
    reason: z.string().trim().max(1000, 'До 1000 символов').optional().default(''),
  })
  .refine((v) => v.decision === 'approve' || v.reason.length >= 3, { path: ['reason'], message: 'Укажите причину' })
  .refine((v) => v.kind === 'revision' || v.items.every((i) => i.version), { path: ['items'], message: 'Список устарел — обновите страницу' });
export type ModerationBatchInput = z.infer<typeof moderationBatchSchema>;

const productIds = z.array(z.string().uuid()).min(1, 'Ничего не выбрано').max(MODERATION_PAGE, PER_BATCH).transform((ids) => [...new Set(ids)]);
export const productIdsSchema = z.object({ ids: productIds });
export const takedownSchema = rejectSchema.extend({ ids: productIds });
export type TakedownInput = z.infer<typeof takedownSchema>;

/** Одобрение из карточки: version — то, что модератор видел на экране */
export const approveSchema = z.object({ version: z.string().max(60).optional() }).default({});

export const contentQuerySchema = z.object({
  status: z.enum(['pending', 'published']).default('pending'),
  /** Название или ссылка на страницу журнала */
  q: z.string().trim().max(500).default(''),
});
export type ContentQuery = z.infer<typeof contentQuerySchema>;
