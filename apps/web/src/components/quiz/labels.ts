import { BUDGETS, DRESS_CODES, PREMIUM_BUDGETS } from '@aesculap/shared';

/** Названия ответов обеих анкет: в списке различий и в просьбе проверить поле */
export const FIELD_LABELS: Record<string, string> = {
  gender: 'Пол', name: 'Имя', age: 'Возраст', heightCm: 'Рост', weightKg: 'Вес', sizeTop: 'Размер верха', sizeBottom: 'Размер низа', sizeShoes: 'Размер обуви',
  dressCode: 'Цвет формы', dressColorIds: 'Цвета клиники', skinTone: 'Тон кожи', hair: 'Цвет волос', eyes: 'Цвет глаз',
  specialtyIds: 'Специальность', specialtyGroupIds: 'Место работы', budgetRange: 'Бюджет',
};

const SHADE = { light: 'светлые', dark: 'тёмные' };
const CODES: Record<string, Record<string, string>> = {
  gender: { female: 'женский', male: 'мужской' }, skinTone: { warm: 'тёплый', cold: 'холодный' }, hair: SHADE, eyes: SHADE,
  dressCode: { free: 'выбираю свободно', clinic: 'задаёт клиника' }, budgetRange: Object.fromEntries([...BUDGETS, ...PREMIUM_BUDGETS].map((b) => [b.id, b.label])),
};
export const valueText = (field: string, v: unknown) => (v == null || v === '' ? 'не указано' : (CODES[field]?.[String(v)] ?? String(v)));

/** Ответ о цвете формы одной строкой: сводка анкеты и профиль. null — не указан */
export const dressText = (code: string | null | undefined, colors: string[]) =>
  code === 'free' ? DRESS_CODES.free : code === 'clinic' ? `Задаёт клиника${colors.length ? `: ${colors.join(', ').toLowerCase()}` : ''}` : null;

/** Названия шагов во вкладке браузера: по ним экранный диктор узнаёт, что шаг сменился */
export const STEP_NAMES = ['Для кого', 'Параметры', 'Цвет формы', 'Где работаете', 'Бюджет', 'Фото', 'Проверка ответов'];

/** Подпись под размером обуви в обеих анкетах: на коробке чаще европейский, а подбор ищет российский */
export const SHOE_HINT = 'Европейский обычно на 1 больше: EU 39 — это 38. Без размера обувь не подберём.';
