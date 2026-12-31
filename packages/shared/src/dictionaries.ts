import { z } from './zod.js';

/** Чем раздел каталога служит в капсуле (ТЗ §5.2). Костюм и платье закрывают и верх, и низ */
export const CAPSULE_SLOTS = {
  top: 'Топ', pants: 'Брюки', suit: 'Костюм', dress: 'Платье', gown: 'Халат', shoes: 'Обувь', headwear: 'Головной убор', accessory: 'Аксессуар',
} as const;
export type CapsuleSlotId = keyof typeof CAPSULE_SLOTS;
const slotIds = Object.keys(CAPSULE_SLOTS) as [CapsuleSlotId, ...CapsuleSlotId[]];
export const isCapsuleSlot = (s: string | null | undefined): s is CapsuleSlotId => Boolean(s) && Object.hasOwn(CAPSULE_SLOTS, s!);

/** Места капсулы — что нужно специальности. Костюма среди них нет: он занимает сразу два */
export const CAPSULE_PLACES = ['top', 'pants', 'gown', 'shoes', 'headwear', 'accessory'] as const satisfies readonly CapsuleSlotId[];
export type CapsulePlace = (typeof CAPSULE_PLACES)[number];
/** Состав, если у специальности нет своего. Шапочка — только там, где её носят: врачу УЗИ и администратору она не нужна */
export const DEFAULT_PLACES: readonly CapsulePlace[] = ['top', 'pants', 'gown', 'shoes', 'accessory'];

/** Семейства цветов: по ним подбирается палитра цветотипа (ТЗ §5.2) */
export const COLOR_FAMILIES = {
  'neutral-light': 'Светлые нейтральные',
  'neutral-dark': 'Тёмные нейтральные',
  warm: 'Тёплые',
  green: 'Зелёные',
  teal: 'Бирюзовые',
  blue: 'Синие',
  purple: 'Фиолетовые',
} as const;
const familyIds = Object.keys(COLOR_FAMILIES) as [keyof typeof COLOR_FAMILIES, ...(keyof typeof COLOR_FAMILIES)[]];

const name = z.string().trim().min(2, 'Название — от 2 символов').max(60);
const slug = z
  .string()
  .trim()
  .max(60)
  .regex(/^[a-z0-9-]*$/, 'Только латиница, цифры и дефис')
  .optional()
  .default('');
const position = z.coerce.number().int().min(0).max(999).optional().default(0);

export type Pack = { weightG: number; lengthMm: number; widthMm: number; heightMm: number };
const PACKS: Record<CapsuleSlotId, Pack> = {
  top: { weightG: 250, lengthMm: 280, widthMm: 220, heightMm: 30 },
  pants: { weightG: 400, lengthMm: 300, widthMm: 250, heightMm: 40 },
  gown: { weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 50 },
  shoes: { weightG: 900, lengthMm: 330, widthMm: 220, heightMm: 130 },
  suit: { weightG: 600, lengthMm: 300, widthMm: 250, heightMm: 60 },
  dress: { weightG: 400, lengthMm: 300, widthMm: 250, heightMm: 40 },
  headwear: { weightG: 150, lengthMm: 200, widthMm: 150, heightMm: 40 },
  accessory: { weightG: 150, lengthMm: 200, widthMm: 150, heightMm: 40 },
};
export const PACK_FIELDS = ['weightG', 'lengthMm', 'widthMm', 'heightMm'] as const;

/** Вес и габариты посылки, если поставщик их не указал: из категории, её раздела или обычные для такой вещи */
export function defaultPack(c: { slot: string | null } & Partial<Record<keyof Pack, number | null>>, parent?: Partial<Record<keyof Pack, number | null>> | null): Pack {
  const base = PACKS[c.slot as CapsuleSlotId] ?? PACKS.suit;
  return Object.fromEntries(PACK_FIELDS.map((f) => [f, c[f] ?? parent?.[f] ?? base[f]])) as Pack;
}

const pack = (max: number, what: string) =>
  z.preprocess((v) => (v === '' ? null : v), z.coerce.number().int(`${what} — целое число`).min(1, `${what} больше нуля`).max(max, `${what} — не больше ${max}`).nullable().optional().default(null));
export const categorySchema = z.object({
  name, slug, parentId: z.string().uuid().nullable().optional().default(null), slot: z.enum(slotIds).nullable().optional().default(null), position,
  weightG: pack(30_000, 'Вес'), lengthMm: pack(1500, 'Длина'), widthMm: pack(1500, 'Ширина'), heightMm: pack(1500, 'Высота'),
});
export const specialtyGroupSchema = z.object({ name, position });
export const specialtySchema = z.object({ name, slug, groupId: z.string().uuid('Выберите группу'), slots: z.array(z.enum(CAPSULE_PLACES)).max(CAPSULE_PLACES.length).default([]), position });
export const colorSchema = z.object({ name, hex: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Цвет в формате #RRGGBB'), colorFamily: z.enum(familyIds) });

const table = z.object({ columns: z.array(z.string().max(40)).min(1).max(10), rows: z.array(z.array(z.string().max(20)).max(10)).max(30) });
export const brandSchema = z.object({ name, sizeChart: z.object({ clothes: table, shoes: table }).nullable().optional().default(null) });
export const brandMergeSchema = z.object({ intoId: z.string().uuid('Выберите бренд') });

export type CategoryInput = z.infer<typeof categorySchema>;
export type SpecialtyGroupInput = z.infer<typeof specialtyGroupSchema>;
export type SpecialtyInput = z.infer<typeof specialtySchema>;
export type ColorInput = z.infer<typeof colorSchema>;
export type BrandInput = z.infer<typeof brandSchema>;
