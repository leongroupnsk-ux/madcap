import { z } from './zod.js';
import { emailSchema } from './auth.js';
import { isValidInn } from './inn.js';

const phoneSchema = z
  .string()
  .trim()
  .transform((v) => v.replace(/[^\d+]/g, ''))
  .refine((v) => /^\+?\d{10,15}$/.test(v), 'Введите телефон, например +7 999 123-45-67');

export const innSchema = z
  .string()
  .trim()
  .transform((v) => v.replace(/\s/g, ''))
  .refine(isValidInn, 'Проверьте ИНН: 10 цифр для организации, 12 — для ИП');

/** Заявка на подключение (ТЗ §7.1). */
export const supplierApplicationSchema = z.object({
  company: z.string().trim().min(2, 'Укажите название компании').max(200),
  inn: innSchema,
  contactName: z.string().trim().min(2, 'Как к вам обращаться').max(120),
  phone: phoneSchema,
  email: emailSchema,
  assortment: z.string().trim().min(3, 'Опишите ассортимент').max(1000),
  acceptPdn: z.literal(true, { error: 'Нужно согласие на обработку данных' }),
});
export type SupplierApplicationInput = z.infer<typeof supplierApplicationSchema>;

export const rejectSchema = z.object({ reason: z.string().trim().min(3, 'Укажите причину').max(1000) });

export const SupplierMemberRole = { owner: 'owner', catalog: 'catalog', warehouse: 'warehouse' } as const;
export type SupplierMemberRole = (typeof SupplierMemberRole)[keyof typeof SupplierMemberRole];
export const MEMBER_ROLE_LABEL: Record<SupplierMemberRole, string> = {
  owner: 'Владелец',
  catalog: 'Каталог',
  warehouse: 'Склад',
};

export const inviteMemberSchema = z.object({
  email: emailSchema,
  role: z.enum(['catalog', 'warehouse']),
});

// ─── поставщик в админке ───────────────────────────────────────────────

export const SUPPLIER_STATUS_LABEL = {
  pending: 'Не активирован',
  active: 'Работает',
  paused: 'Приостановлен',
  blocked: 'Заблокирован',
} as const;
export type SupplierStatusId = keyof typeof SUPPLIER_STATUS_LABEL;
/** Кабинет, API и фиды работают. На витрине — только active */
export const SUPPLIER_WORKS = ['active', 'paused'] as const;
export const supplierWorks = (status: string) => (SUPPLIER_WORKS as readonly string[]).includes(status);

/** from — статус, который видел сотрудник: если его уже сменили, решение принимается заново */
export const supplierStatusSchema = z
  .object({
    from: z.enum(['pending', 'active', 'paused', 'blocked']),
    to: z.enum(['active', 'paused', 'blocked']),
    reason: z.string().trim().max(500, 'До 500 символов').optional().default(''),
  })
  .refine((v) => v.from !== v.to, { path: ['to'], message: 'Статус уже такой' })
  .refine((v) => v.to === 'active' || v.reason.length >= 3, { path: ['reason'], message: 'Укажите причину' });
export type SupplierStatusInput = z.infer<typeof supplierStatusSchema>;

/** Ставка НДС в чеке: код ЮKassa → название. Расчётные ставки (5/105, 22/122…) и отменённые 20% не предлагаем */
export const VAT_LABEL: Record<number, string> = { 1: 'Без НДС', 2: '0%', 7: '5%', 8: '7%', 3: '10%', 11: '22%' };
export const VAT_CODES = [1, 2, 7, 8, 3, 11];
/** Ставка вне списка могла остаться в базе: показываем её как есть, а форма просит выбрать действующую */
export const vatLabel = (code: number) => VAT_LABEL[code] ?? (code === 4 ? '20% (ставка отменена)' : `код ${code} (ставка не действует)`);

export const supplierTermsSchema = z.object({
  commissionPct: z.coerce
    .number({ error: 'Комиссия — число' })
    .min(0, 'Комиссия — от 0%')
    .max(30, 'Комиссия — до 30%')
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'Не больше двух знаков после запятой'),
  vatCode: z.coerce.number().refine((v) => VAT_CODES.includes(v), 'Выберите ставку НДС'),
  /** Что показывала форма: условия мог сменить другой сотрудник */
  was: z.object({ commissionBp: z.number().int(), vatCode: z.number().int() }),
});
export type SupplierTermsInput = z.infer<typeof supplierTermsSchema>;

export const supplierRequisitesSchema = z
  .object({
    legalName: z.string().trim().min(2, 'Укажите название').max(200),
    inn: innSchema,
    kpp: z.string().trim().regex(/^(\d{9})?$/, 'КПП — 9 цифр').optional().default(''),
    contactName: z.string().trim().min(2, 'Укажите контактное лицо').max(120),
    contactPhone: phoneSchema,
    contactEmail: emailSchema,
  })
  .refine((v) => v.inn.length !== 12 || !v.kpp, { path: ['kpp'], message: 'У ИП нет КПП' });
export type SupplierRequisitesInput = z.infer<typeof supplierRequisitesSchema>;

/** Профиль и склад поставщика (ТЗ §7.9). */
export const supplierSettingsSchema = z.object({
  description: z.string().trim().max(500).optional().default(''),
  warehouseAddress: z.string().trim().min(5, 'Укажите адрес склада').max(300),
  cdekCityCode: z.coerce.number().int('Код города СДЭК — целое число').positive('Код города СДЭК обязателен'),
  shipDays: z.coerce.number().int().min(0).max(14),
  /** Пункт СДЭК, куда сдаются посылки: без него не создать накладную */
  cdekShipmentPoint: z.string().trim().max(40).optional().default(''),
  /** Куда покупатели отправляют возвраты; пусто — на адрес склада */
  returnAddress: z.string().trim().max(300).optional().default(''),
});
export type SupplierSettingsInput = z.infer<typeof supplierSettingsSchema>;

export const ModerationStatus = { draft: 'draft', pending: 'pending', published: 'published', rejected: 'rejected', hidden: 'hidden' } as const;
export type ModerationStatus = (typeof ModerationStatus)[keyof typeof ModerationStatus];
export const MODERATION_LABEL: Record<ModerationStatus, string> = {
  draft: 'Черновик',
  pending: 'На модерации',
  published: 'Опубликован',
  rejected: 'Отклонён',
  hidden: 'Снят с витрины',
};

export const GENDER_LABEL = { female: 'Женский', male: 'Мужской', unisex: 'Унисекс' } as const;


/** Деньги в форме — рубли (с копейками), в API и БД — копейки. */
const rubles = z.coerce.number().nonnegative('Цена не может быть отрицательной').max(1_000_000);

export const variantSchema = z
  .object({
    id: z.string().uuid().optional(),
    /** Номер нового варианта, который придумала форма: по нему узнаём его, если ответ на прошлое сохранение потерялся */
    key: z.string().uuid().optional(),
    sku: z.string().trim().min(1, 'SKU обязателен').max(64),
    /** Как удобно поставщику: «48», «L», «48-50 / 170-176» — к справочнику приводит normalizeVariant */
    size: z.string().trim().min(1, 'Размер обязателен').max(60),
    heightRange: z.string().trim().max(40).optional().nullable(),
    colorId: z.string().uuid('Выберите цвет'),
    price: rubles.refine((v) => v > 0, 'Укажите цену'),
    oldPrice: rubles.optional().nullable(),
    stock: z.coerce.number().int().min(0, 'Остаток не может быть отрицательным').max(100_000),
    /** Остаток, который форма показывала при открытии: совпал с stock — поставщик его не трогал, и он не меняется */
    stockWas: z.coerce.number().int().min(0).optional().nullable(),
    weightG: z.coerce.number().int().positive('Вес обязателен для СДЭК'),
    lengthMm: z.coerce.number().int().positive('Габариты обязательны для СДЭК'),
    widthMm: z.coerce.number().int().positive('Габариты обязательны для СДЭК'),
    heightMm: z.coerce.number().int().positive('Габариты обязательны для СДЭК'),
  })
  .refine((v) => v.oldPrice == null || v.oldPrice === 0 || v.oldPrice > v.price, {
    path: ['oldPrice'],
    message: 'Старая цена должна быть выше текущей',
  });
export type VariantInput = z.infer<typeof variantSchema>;

export const productTextSchema = z.object({
  title: z.string().trim().min(2, 'Название обязательно').max(150),
  brandId: z.string().uuid('Выберите бренд'),
  categoryId: z.string().uuid('Выберите категорию'),
  gender: z.enum(['female', 'male', 'unisex']),
  fabric: z.string().trim().max(200).optional().default(''),
  treatment: z.string().trim().max(200).optional().default(''),
  washing: z.string().trim().max(200).optional().default(''),
  description: z.string().trim().max(5000).optional().default(''),
  /** Премиум-коллекция — участвует в премиальном подборе /premium */
  premium: z.boolean().optional().default(false),
  specialtyIds: z.array(z.string().uuid()).max(20).default([]),
});
export type ProductText = z.infer<typeof productTextSchema>;

/**
 * Тексты и свойства карточки, открытой в двух вкладках: изменённое в форме — поверх того, что на сервере сейчас. was — что форма показывала.
 * Специальности — по одной: добавленные в обеих вкладках остаются все
 */
export function rebaseText(was: ProductText, mine: ProductText, now: ProductText): ProductText {
  const pick = <K extends keyof ProductText>(key: K) => (mine[key] === was[key] ? now[key] : mine[key]);
  return {
    title: pick('title'),
    brandId: pick('brandId'),
    categoryId: pick('categoryId'),
    gender: pick('gender'),
    fabric: pick('fabric'),
    treatment: pick('treatment'),
    washing: pick('washing'),
    description: pick('description'),
    premium: pick('premium'),
    specialtyIds: [...new Set([...now.specialtyIds.filter((id) => mine.specialtyIds.includes(id) || !was.specialtyIds.includes(id)), ...mine.specialtyIds.filter((id) => !was.specialtyIds.includes(id))])],
  };
}

/** Требования к отправке на модерацию (ТЗ §7.3): минимум 3 фото и хотя бы один вариант. */
export const MIN_PHOTOS = 3;
export const MAX_PHOTOS = 8;
export const MAX_VIDEOS = 2;

export const productMediaOrderSchema = z.object({
  order: z.array(z.string().uuid()).max(MAX_PHOTOS + MAX_VIDEOS),
  mainId: z.string().uuid().nullable(),
  /**
   * Что форма знает: список и главное фото — при открытии, uploaded — что с тех пор загружала сама. По нему видно, что убрали
   * в этой форме, а что загрузили в соседней вкладке: чего форма не видела, остаётся, чего в ней не меняли — не меняется
   */
  was: z
    .object({
      order: z.array(z.string().uuid()).max(500),
      mainId: z.string().uuid().nullable(),
      uploaded: z.array(z.string().uuid()).max(500).default([]),
    })
    .optional(),
});

const shownText = z.string().trim();
const shownSize = z.number().nullable();
/** Что форма показывала: при открытии или после прошлого сохранения. Чего в ней не меняли, остаётся таким, как на сервере сейчас */
const productWasSchema = z.object({
  title: shownText,
  brandId: z.string(),
  categoryId: z.string(),
  gender: productTextSchema.shape.gender,
  fabric: shownText,
  treatment: shownText,
  washing: shownText,
  description: shownText,
  premium: z.boolean(),
  specialtyIds: z.array(z.string()).max(200),
  variants: z
    .array(
      z.object({
        id: z.string().uuid(), sku: shownText, size: shownText, heightRange: shownText.nullable(), colorId: z.string(),
        price: z.number(), oldPrice: z.number().nullable(), weightG: shownSize, lengthMm: shownSize, widthMm: shownSize, heightMm: shownSize,
      }),
    )
    .max(1000),
});

export const productSaveSchema = productTextSchema.extend({
  variants: z.array(variantSchema).max(200),
  media: productMediaOrderSchema,
  was: productWasSchema.optional(),
});
export type ProductSaveInput = z.infer<typeof productSaveSchema>;
/** requestId — номер новой карточки, который придумала форма: повтор запроса после обрыва связи не создаст второй товар */
export const productCreateSchema = productSaveSchema.extend({ requestId: z.string().uuid().optional() });
export type ProductCreateInput = z.infer<typeof productCreateSchema>;

export const MAX_PHOTO_MB = 8;
export const MAX_VIDEO_MB = 100;
export const MAX_VIDEO_SECONDS = 60;

/** Соответствие значения из файла поставщика справочнику площадки; label пуст — «не указано» */
export const importMappingSchema = z.object({
  kind: z.enum(['category', 'color', 'size', 'height']),
  /** Для размера: чей он. «38» у обуви и у халата — разные размеры */
  of: z.enum(['shoes', 'accessory', 'kids']).nullable().optional(),
  label: z.string().max(200),
  categoryId: z.string().uuid().nullable().optional(),
  colorId: z.string().uuid().nullable().optional(),
  value: z.string().trim().max(40).nullable().optional(),
  /** Только для категорий: такие товары не загружать */
  skip: z.boolean().optional(),
});
export type ImportMappingInput = z.infer<typeof importMappingSchema>;
/** jobId — импорт, который после сохранения нужно проверить заново */
export const importMappingsSchema = z.object({ items: z.array(importMappingSchema).min(1).max(300), jobId: z.string().uuid().nullable().optional().default(null) });
export type ImportMappingsInput = z.infer<typeof importMappingsSchema>;
