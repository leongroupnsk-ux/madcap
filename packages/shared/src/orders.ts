import { stepUpSchema } from './auth.js';
import { mskParts } from './format.js';
import { isValidInn } from './inn.js';
import { z } from './zod.js';

/** Корзина (ТЗ §6.1): строки одинаковы у гостя и у вошедшего. */
export const cartLineSchema = z.object({
  variantId: z.string().uuid(),
  qty: z.number().int().min(1).max(99),
  fromCapsule: z.boolean().optional(),
});
export const cartSchema = z.object({ lines: z.array(cartLineSchema).max(100) });
export type CartLineInput = z.infer<typeof cartLineSchema>;

const phone = z
  .string()
  .transform((v) => v.replace(/[^\d+]/g, ''))
  .refine((v) => /^(\+7|8)\d{10}$/.test(v), 'Телефон в формате +7 999 123-45-67')
  .transform((v) => `+7${v.slice(-10)}`);

export const recipientSchema = z.object({
  name: z.string().trim().min(2, 'Укажите имя получателя').max(120),
  phone,
  email: z.string().trim().email('Проверьте email'),
});
/** Правка из карточки заказа: приходит только то, что меняют */
export const recipientEditSchema = recipientSchema.partial();
export type RecipientEditInput = z.infer<typeof recipientEditSchema>;

/** В СДЭК уходит 255 символов, и первыми — подъезд с домофоном, если не поместились в адрес: столько комментария курьер увидит всегда */
export const COURIER_COMMENT_MAX = 150;

const addressFields = z.object({
  type: z.enum(['pvz', 'courier']),
  cityCode: z.number().int().positive(),
  city: z.string().trim().min(1).max(120),
  street: z.string().trim().max(200).optional(),
  flat: z.string().trim().max(20).optional(),
  intercom: z.string().trim().max(20).optional(),
  entrance: z.string().trim().max(20).optional(),
  floor: z.string().trim().max(20).optional(),
  comment: z.string().trim().max(COURIER_COMMENT_MAX, `Комментарий — до ${COURIER_COMMENT_MAX} символов`).optional(),
  pvzCode: z.string().trim().max(40).optional(),
  pvzAddress: z.string().trim().max(300).optional(),
});
/** Чего не хватает адресу: поле и подсказка */
export const addressGap = (a: { type: string; street?: string; pvzCode?: string }) =>
  a.type === 'courier' && !a.street ? { field: 'street', message: 'Укажите улицу и дом' } : a.type === 'pvz' && !a.pvzCode ? { field: 'pvzCode', message: 'Выберите пункт выдачи' } : null;
export const addressSchema = addressFields.superRefine((a, ctx) => {
  const gap = addressGap(a);
  if (gap) ctx.addIssue({ code: 'custom', path: [gap.field], message: gap.message });
});
export type AddressInput = z.infer<typeof addressSchema>;
/** Правка из карточки заказа. Города и способа доставки здесь нет: от них зависит цена заказа */
export const addressEditSchema = addressFields.omit({ type: true, cityCode: true, city: true, pvzAddress: true }).strict();
export type AddressEditInput = z.infer<typeof addressEditSchema>;

export const ORDER_NOTE_MAX = 2000;
export const orderNoteSchema = z.object({ text: z.string().trim().min(1, 'Напишите заметку').max(ORDER_NOTE_MAX, `Заметка — до ${ORDER_NOTE_MAX} символов`) });

export const checkoutSchema = z.object({
  recipient: recipientSchema,
  /** Доставка по каждому поставщику: ключ — supplierId */
  delivery: z.record(z.string().uuid(), addressSchema),
  saveAddresses: z.boolean().optional(),
});
export type CheckoutInput = z.infer<typeof checkoutSchema>;

export const ORDER_STATUS_LABEL: Record<string, string> = {
  pending_payment: 'Ждёт оплаты',
  paid: 'Оплачен',
  cancelled: 'Отменён',
};

export const SHIPMENT_STATUS_LABEL: Record<string, string> = {
  awaiting_payment: 'Ждёт оплаты',
  new: 'Оплачен',
  confirmed: 'Подтверждён поставщиком',
  packed: 'Упакован',
  handed_over: 'Передан в СДЭК',
  in_transit: 'В пути',
  ready_for_pickup: 'Готов к выдаче',
  delivered: 'Доставлен',
  cancelled: 'Отменён',
  rejected: 'Отклонён поставщиком',
  returning: 'Не вручён, едет обратно',
  returned: 'Вернулся поставщику',
  lost: 'Утрачен в СДЭК',
};

/** Записи в истории отправления: статусы и то, что статус не меняет */
export const SHIPMENT_EVENT_LABEL: Record<string, string> = {
  ...SHIPMENT_STATUS_LABEL,
  track: 'Трек-номер',
  recipient_changed: 'Данные получателя изменены',
  waybill: 'Накладная СДЭК',
  waybill_dropped: 'Накладная СДЭК удалена',
  sent_anyway: 'СДЭК везёт отменённую посылку',
  delivered_anyway: 'Вручена отменённая посылка',
  delivered_partial: 'Вручена часть вещей',
  refund_manual: 'Возврат от поддержки',
  refund_refused: 'Возврат денег отклонён',
  return_requested: 'Запрошен возврат',
  return_accepted: 'Возврат согласован',
  return_sent: 'Вещь отправлена обратно',
  return_received: 'Вещь у поставщика',
  return_refunded: 'Деньги за возврат',
  return_approved: 'Возврат принят',
  return_rejected: 'Возврат отклонён',
  return_disputed: 'Возврат решает поддержка',
  return_cancelled: 'Возврат отменён',
  return_reopened: 'Возврат снова открыт',
};

/** Порядок таймлайна отправления (ТЗ §6.6) */
export const SHIPMENT_FLOW = ['new', 'confirmed', 'packed', 'handed_over', 'in_transit', 'ready_for_pickup', 'delivered'] as const;

/** Отмена возможна до передачи в доставку */
export const CANCELLABLE_SHIPMENT = ['awaiting_payment', 'new', 'confirmed', 'packed'];

/** СДЭК не довёз посылку до покупателя: что делать с деньгами, решает поддержка */
export const UNDELIVERED_SHIPMENT = ['returning', 'returned', 'lost'];

const DAY_MS = 86_400_000;
/** 23:59:59 по Москве суток с порядковым номером day (mskParts) */
const endOf = (day: number) => new Date((day + 1) * DAY_MS - 3 * 3_600_000 - 1000);
const endOfDay = (d: string | Date, days: number) => endOf(mskParts(d).day + days);
/** Нерабочие праздничные дни по Трудовому кодексу, «месяц-день» */
const HOLIDAYS = ['1-1', '1-2', '1-3', '1-4', '1-5', '1-6', '1-7', '1-8', '2-23', '3-8', '5-1', '5-9', '6-12', '11-4'];
/** Дни отдыха, перенесённые правительством. Обновлять каждую осень, когда выходит постановление на следующий год */
const MOVED_DAYS_OFF = ['2027-02-22', '2027-05-03', '2027-05-10', '2027-06-14', '2027-11-05', '2027-12-31'];
const isWorkday = (day: number) => {
  const d = new Date(day * DAY_MS);
  return d.getUTCDay() % 6 !== 0 && !HOLIDAYS.includes(`${d.getUTCMonth() + 1}-${d.getUTCDate()}`) && !MOVED_DAYS_OFF.includes(d.toISOString().slice(0, 10));
};

/** Сдать посылку в СДЭК — до конца дня: «отгрузка 1 день» при подтверждении 5-го значит «по 6-е включительно» */
export const shipDeadline = (confirmedAt: string | Date, shipDays: number) => endOfDay(confirmedAt, shipDays);
/** Утром последнего дня, в 9:00, — напоминание поставщику */
export const shipReminderAt = (shipBy: string | Date) => new Date(new Date(shipBy).getTime() - 15 * 3_600_000);

// ─── возврат вещи ──────────────────────────────────────────────────────

/** Вещь не подошла: 7 дней со дня, следующего за получением */
export const RETURN_DAYS = 7;
/** Брак или пересорт: два года — столько закон даёт на претензию, если у вещи нет своего гарантийного срока */
export const DEFECT_YEARS = 2;
/** Столько поставщик думает над заявкой; потом решает поддержка */
export const RETURN_ANSWER_DAYS = 3;
/** По закону деньги возвращаются не позже чем через 10 дней со дня заявки */
export const RETURN_MONEY_DAYS = 10;
export const returnMoneyUntil = (createdAt: string | Date) => endOfDay(createdAt, RETURN_MONEY_DAYS);

export const RETURN_KIND_LABEL = {
  fit: 'Не подошла',
  defect: 'Брак',
  wrong: 'Прислали не то',
} as const;
export type ReturnKind = keyof typeof RETURN_KIND_LABEL;
/** Виноват продавец: и доставку заказа, и обратную дорогу оплачивает он */
export const sellerFault = (kind: string) => kind !== 'fit';

/** До какого момента можно подать заявку: последний день — целиком, а выпал на выходной — до ближайшего рабочего (ГК, ст. 193) */
export const returnUntil = (deliveredAt: string | Date, kind: ReturnKind) => {
  const at = mskParts(deliveredAt);
  let day = sellerFault(kind) ? Math.floor(Date.UTC(at.year + DEFECT_YEARS, at.month, at.date) / DAY_MS) : at.day + RETURN_DAYS;
  while (!isWorkday(day)) day++;
  return endOf(day);
};

export const RETURN_STATUS_LABEL: Record<string, string> = {
  requested: 'Ждёт ответа поставщика',
  approved: 'Согласован, ждёт отправки',
  sent: 'Вещь отправлена',
  received: 'Вещь у поставщика',
  refunded: 'Деньги возвращены',
  rejected: 'Отклонён',
  disputed: 'Решает поддержка',
  cancelled: 'Отменён',
};
/** Заявка открыта: вторую по тому же отправлению подать нельзя */
export const OPEN_RETURN = ['requested', 'approved', 'sent', 'received', 'disputed'];

export const RETURN_METHOD_LABEL = {
  cdek: 'Через СДЭК',
  post: 'Почтой России',
  pickup: 'Заберёт курьер поставщика',
  keep: 'Отправлять не нужно',
} as const;
export type ReturnMethod = keyof typeof RETURN_METHOD_LABEL;

export const cdekTrackUrl = (track: string) => `https://www.cdek.ru/ru/tracking?order_id=${encodeURIComponent(track)}`;

/** Реквизиты получателя выплат (ТЗ §7.8): платить на них начинаем после проверки */
export const payoutDetailsSchema = z.object({
  legalName: z.string().trim().min(3, 'Укажите юрлицо').max(200),
  inn: z.string().trim().refine(isValidInn, 'Проверьте ИНН: 10 цифр для организации, 12 — для ИП'),
  account: z.string().trim().regex(/^\d{20}$/, 'Расчётный счёт — 20 цифр'),
  bik: z.string().trim().regex(/^04\d{7}$/, 'БИК — 9 цифр, начинается с 04'),
});
export type PayoutDetailsInput = z.infer<typeof payoutDetailsSchema>;
/** Заявка на новые реквизиты: от неё зависит, куда уйдут деньги, поэтому с паролем и кодом */
export const payoutRequestSchema = payoutDetailsSchema.extend(stepUpSchema.shape);
export type PayoutRequestInput = z.infer<typeof payoutRequestSchema>;

export const returnRequestSchema = z.object({
  kind: z.enum(['fit', 'defect', 'wrong']).default('fit'),
  items: z
    .array(z.object({ itemId: z.string().uuid(), qty: z.number().int().min(1).max(99) }))
    .min(1, 'Выберите товары для возврата')
    .max(100)
    .refine((items) => new Set(items.map((i) => i.itemId)).size === items.length, 'Каждый товар — одной строкой'),
  reason: z.string().trim().min(3, 'Опишите причину возврата').max(500),
});
export type ReturnRequestInput = z.infer<typeof returnRequestSchema>;

/** Согласие на возврат: как и куда покупателю отправить вещь */
export const returnApproveSchema = z
  .object({
    method: z.enum(['cdek', 'post', 'pickup', 'keep']),
    address: z.string().trim().max(300).optional().default(''),
    note: z.string().trim().max(500).optional().default(''),
  })
  .refine((v) => !['cdek', 'post'].includes(v.method) || v.address.length >= 5, { path: ['address'], message: 'Укажите адрес, куда отправить вещь' });
export type ReturnApproveInput = z.infer<typeof returnApproveSchema>;

/** Покупатель отправил вещь. Трек-номер — если есть: курьер поставщика его не даёт */
export const returnSentSchema = z.object({ trackNo: z.string().trim().max(60).optional().default('') });

export const reasonSchema = z.object({ reason: z.string().trim().min(3, 'Укажите причину').max(500) });

export const maskAccount = (acc: string | null | undefined) => (acc ? `•••• ${acc.slice(-4)}` : null);

/** Отказ поставщика: outOfStock — позиции, которых не оказалось на складе. Причина нужна, если дело не в наличии */
export const shipmentRejectSchema = z
  .object({ reason: z.string().trim().max(1000).optional().default(''), outOfStock: z.array(z.string().uuid()).max(100).optional().default([]) })
  .refine((v) => v.outOfStock.length > 0 || v.reason.length >= 3, { path: ['reason'], message: 'Укажите причину' });
export type ShipmentRejectInput = z.infer<typeof shipmentRejectSchema>;
