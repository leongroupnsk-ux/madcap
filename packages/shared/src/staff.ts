import { emailSchema } from './auth.js';
import { supportPhone } from './support.js';
import { z } from './zod.js';

/** Роли сотрудников админки (ТЗ §8). Владелец (или роль не задана) — все права. */
export const STAFF_ROLES = {
  owner: 'Владелец',
  moderator: 'Модератор',
  editor: 'Редактор',
  support: 'Поддержка',
  stylist: 'Стилист',
} as const;
export type StaffRoleId = keyof typeof STAFF_ROLES;

/**
 * Области админки и кто, кроме владельца, в них работает. money — здесь двигают деньги или решают, кому сколько достанется
 * (в акциях — комиссия площадки и цена со скидкой): ролям с таким разделом код входа обязателен.
 */
export const STAFF_AREAS = {
  dashboard: { label: 'Дашборд платформы', roles: ['support'], money: false },
  orders: { label: 'Заказы и платежи', roles: ['support'], money: true },
  suppliers: { label: 'Поставщики и их заявки', roles: ['moderator', 'support'], money: false },
  supplierPause: { label: 'Приостановка продаж поставщика', roles: ['support'], money: false },
  supplierTerms: { label: 'Условия, реквизиты и блокировка поставщиков', roles: [], money: true },
  moderation: { label: 'Модерация', roles: ['moderator', 'editor'], money: false },
  catalog: { label: 'Справочники и витрина', roles: ['editor'], money: false },
  editorial: { label: 'Журнал редакции', roles: ['editor'], money: false },
  promotions: { label: 'Акции', roles: ['editor', 'moderator'], money: true },
  payouts: { label: 'Выплаты поставщиков', roles: ['support'], money: true },
  users: { label: 'Пользователи', roles: ['support'], money: false },
  stylist: { label: 'Консультации стилиста', roles: ['stylist'], money: false },
  premium: { label: 'Заявки премиум', roles: ['support'], money: true },
  system: { label: 'Сотрудники, журнал, настройки', roles: [], money: true },
} as const satisfies Record<string, { label: string; roles: StaffRoleId[]; money: boolean }>;
export type StaffArea = keyof typeof STAFF_AREAS;

export function canAccess(staffRole: StaffRoleId | null | undefined, area: StaffArea): boolean {
  if (!staffRole || staffRole === 'owner') return true;
  return (STAFF_AREAS[area].roles as readonly StaffRoleId[]).includes(staffRole);
}

/** Денежные разделы, открытые роли */
export const moneyAreas = (role: StaffRoleId) => (Object.keys(STAFF_AREAS) as StaffArea[]).filter((a) => STAFF_AREAS[a].money && canAccess(role, a));

/** Кому код входа обязателен всегда. Считается по таблице разделов: новый денежный раздел или новый доступ учтётся сам */
export const MONEY_ROLES = (Object.keys(STAFF_ROLES) as StaffRoleId[]).filter((r) => moneyAreas(r).length > 0);

/**
 * Сигналы сотрудникам: получает каждый, кому открыт раздел. Владельцу открыты все. Лишние каждый выключает у себя.
 */
export const STAFF_EVENTS = {
  application: { label: 'Новая заявка поставщика', area: 'suppliers' },
  requisites: { label: 'Поставщик прислал реквизиты', area: 'payouts' },
  moderation: { label: 'Товары на модерации', area: 'moderation' },
  content: { label: 'Статьи и подборки на модерации', area: 'moderation' },
  review: { label: 'Отзывы на модерации', area: 'moderation' },
  return_new: { label: 'Новая заявка на возврат', area: 'orders' },
  return_dispute: { label: 'Возврат ждёт решения поддержки', area: 'orders' },
  order_problem: { label: 'Проблема с заказом: не отгружен, не вручён, утерян, деньги не ушли', area: 'orders' },
  premium: { label: 'Премиум-заявки и сообщения по ним', area: 'premium' },
  stylist: { label: 'Вопросы стилисту', area: 'stylist' },
} as const satisfies Record<string, { label: string; area: StaffArea }>;
export type StaffEvent = keyof typeof STAFF_EVENTS;

/** Счётчики в меню админки: сколько ждёт решения в разделе. Сотрудник получает только счётчики своих разделов */
export const STAFF_BADGES = {
  orders: 'orders',
  applications: 'suppliers',
  moderation: 'moderation',
  content: 'moderation',
  reviews: 'moderation',
  stylist: 'stylist',
  premium: 'premium',
  promotions: 'promotions',
  payouts: 'payouts',
} as const satisfies Record<string, StaffArea>;
export type StaffBadge = keyof typeof STAFF_BADGES;

export const staffNotificationsSchema = z.object({
  mutedEvents: z.array(z.enum(Object.keys(STAFF_EVENTS) as [StaffEvent, ...StaffEvent[]])).transform((e) => [...new Set(e)]),
});

export const staffInviteSchema = z.object({
  email: z.string().trim().toLowerCase().email('Проверьте email'),
  staffRole: z.enum(['owner', 'moderator', 'editor', 'support', 'stylist']),
});

/** Настройки платформы без выкладки (ТЗ §8) */
export const platformSettingsSchema = z.object({
  defaultCommissionPct: z.coerce.number().min(0).max(30, 'Комиссия — до 30%'),
  confirmHours: z.coerce.number().int().min(12, 'Не меньше 12 часов').max(168),
  payMinutes: z.coerce.number().int().min(10, 'Не меньше 10 минут').max(120),
});
export type PlatformSettings = z.infer<typeof platformSettingsSchema>;

/** Контакты поддержки: сайт, письма, экраны ошибок. Пустое поле — берём из окружения сервера */
export const supportSettingsSchema = z.object({
  email: z.string().trim().toLowerCase().refine((v) => !v || emailSchema.safeParse(v).success, 'Введите корректный email'),
  phone: z.string().trim().refine((v) => !v || (/^[\d\s()+-]+$/.test(v) && /^\+7\d{10}$/.test(supportPhone(v))), 'Телефон в формате +7 (999) 123-45-67').transform(supportPhone),
  hours: z.string().trim().max(80, 'До 80 символов').refine((v) => !/[\r\n]/.test(v), 'Одной строкой'),
});
export type SupportSettings = z.infer<typeof supportSettingsSchema>;

/** Роли с обязательным кодом: все денежные и те, что отметил владелец. Настройка могла быть сохранена раньше, чем роль стала денежной */
export const codeRoles = (chosen: readonly string[]) => (Object.keys(STAFF_ROLES) as StaffRoleId[]).filter((r) => MONEY_ROLES.includes(r) || chosen.includes(r));

/** Безопасность админки: роли сотрудников, которые входят только с кодом из приложения. Денежные роли из списка не убрать */
export const securitySettingsSchema = z.object({
  require2faRoles: z
    .array(z.enum(['owner', 'moderator', 'editor', 'support', 'stylist']))
    .refine((r) => MONEY_ROLES.every((m) => r.includes(m)), `Код входа обязателен всем, кто работает с деньгами: ${MONEY_ROLES.map((r) => STAFF_ROLES[r].toLowerCase()).join(', ')}`)
    .transform(codeRoles),
});
export type SecuritySettings = { require2faRoles: StaffRoleId[] };

/** Сотруднику обязателен код входа: без него админка закрыта, а выключить его нельзя */
export const twofaRequired = (user: { role: string; staffRole?: StaffRoleId | null }, security: SecuritySettings) => user.role === 'admin' && security.require2faRoles.includes(user.staffRole ?? 'owner');

/** Код обязателен, а ещё не включён: сначала его настройка */
export const twofaSetupRequired = (user: { role: string; staffRole?: StaffRoleId | null; totpEnabled: boolean }, security: SecuritySettings) => !user.totpEnabled && twofaRequired(user, security);

/** Запрос покупателя на консультацию стилиста (ТЗ §8) */
export const stylistRequestSchema = z.object({
  question: z.string().trim().min(10, 'Опишите вопрос — от 10 символов').max(1000, 'До 1000 символов'),
  sharePhotos: z.boolean(),
});
export type StylistRequestInput = z.infer<typeof stylistRequestSchema>;

export const stylistAnswerSchema = z.object({
  answer: z.string().trim().min(20, 'Ответ — от 20 символов').max(3000, 'До 3000 символов'),
});

/**
 * Шаблон письма из админки (реестр — в API): тема и текст — обычный текст с подстановками {{order.number}}.
 * HTML не допускается: письма уходят как text/plain, а разметка в теме или тексте — признак вставки ссылки-ловушки.
 */
const noHtml = (v: string) => !/<\/?[a-z!][^>]*>/i.test(v);
export const mailTemplateSaveSchema = z.object({
  subject: z
    .string()
    .trim()
    .min(3, 'Тема — от 3 символов')
    .max(200, 'Тема — до 200 символов')
    .refine((v) => !/[\r\n]/.test(v), 'Тема — одной строкой')
    .refine(noHtml, 'HTML в теме не допускается'),
  text: z.string().trim().min(10, 'Текст — от 10 символов').max(10000, 'Текст — до 10 000 символов').refine(noHtml, 'HTML не допускается — письмо уходит обычным текстом'),
});
export type MailTemplateSaveInput = z.infer<typeof mailTemplateSaveSchema>;
