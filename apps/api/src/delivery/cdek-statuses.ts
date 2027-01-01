import type { ShipmentStatus } from '@prisma/client';

/**
 * Статусы заказов СДЭК — приложения 1 и 2 документации (apidoc.cdek.ru, сверено в январе 2027). Каждый код здесь назван явно:
 * незнакомый не угадываем, о нём узнаёт дежурный.
 */
const BEFORE = ['ACCEPTED', 'CREATED', 'INVALID', 'REMOVED'];
/** Приход на склад города отправителя — момент, с которого за посылку отвечает СДЭК */
const TAKEN = ['RECEIVED_AT_SHIPMENT_WAREHOUSE'];
/** RETURNED_TO_* здесь не ошибка: это повторный приход на склад по дороге к покупателю, а не возврат отправителю */
const ON_THE_WAY = [
  'READY_FOR_SHIPMENT_IN_SENDER_CITY', 'RETURNED_TO_SENDER_CITY_WAREHOUSE', 'TAKEN_BY_TRANSPORTER_FROM_SENDER_CITY', 'SENT_TO_TRANSIT_CITY', 'ACCEPTED_IN_TRANSIT_CITY',
  'ENTERED_TO_TRANSIT_WAREHOUSE', 'ACCEPTED_AT_TRANSIT_WAREHOUSE', 'RETURNED_TO_TRANSIT_WAREHOUSE', 'READY_FOR_SHIPMENT_IN_TRANSIT_CITY', 'TAKEN_BY_TRANSPORTER_FROM_TRANSIT_CITY',
  'SENT_TO_SENDER_CITY', 'ACCEPTED_IN_SENDER_CITY', 'SENT_TO_RECIPIENT_CITY', 'ACCEPTED_IN_RECIPIENT_CITY', 'ENTERED_TO_RECIPIENT_CITY_WAREHOUSE', 'ACCEPTED_AT_RECIPIENT_CITY_WAREHOUSE',
  'RETURNED_TO_RECIPIENT_CITY_WAREHOUSE', 'TAKEN_BY_COURIER', 'ENTERED_TO_PICK_UP_POINT', 'IN_CUSTOMS_INTERNATIONAL', 'SHIPPED_TO_DESTINATION', 'PASSED_TO_TRANSIT_CARRIER',
  'IN_CUSTOMS_LOCAL', 'CUSTOMS_COMPLETE',
];
const READY = ['ACCEPTED_AT_PICK_UP_POINT', 'POSTOMAT_POSTED'];
const HANDED = ['DELIVERED', 'POSTOMAT_RECEIVED'];
/** Срок хранения вышел или получатель отказался. Для «не вручён» дальше решает причина */
const FAILED = ['NOT_DELIVERED', 'POSTOMAT_SEIZED'];

/** Другие написания тех же статусов: в документации их нет, но они есть в библиотеках самого СДЭК и посредников */
const ALIASES: Record<string, string> = {
  RECEIVED_AT_SENDER_WAREHOUSE: 'RECEIVED_AT_SHIPMENT_WAREHOUSE',
  READY_TO_SHIP_AT_SENDING_OFFICE: 'READY_FOR_SHIPMENT_IN_SENDER_CITY',
  PASSED_TO_CARRIER_AT_SENDING_OFFICE: 'TAKEN_BY_TRANSPORTER_FROM_SENDER_CITY',
  SEND_TO_TRANSIT_OFFICE: 'SENT_TO_TRANSIT_CITY',
  MET_AT_TRANSIT_OFFICE: 'ACCEPTED_IN_TRANSIT_CITY',
  READY_TO_SHIP_IN_TRANSIT_OFFICE: 'READY_FOR_SHIPMENT_IN_TRANSIT_CITY',
  PASSED_TO_CARRIER_AT_TRANSIT_OFFICE: 'TAKEN_BY_TRANSPORTER_FROM_TRANSIT_CITY',
  MET_AT_SENDING_OFFICE: 'ACCEPTED_IN_SENDER_CITY',
  MET_AT_RECIPIENT_OFFICE: 'ACCEPTED_IN_RECIPIENT_CITY',
  ARRIVED_AT_RECIPIENT_CITY: 'ACCEPTED_IN_RECIPIENT_CITY',
  RETURNED_TO_SENDER_WAREHOUSE: 'RETURNED_TO_SENDER_CITY_WAREHOUSE',
  ENTERED_TO_OFFICE_TRANSIT_WAREHOUSE: 'ENTERED_TO_TRANSIT_WAREHOUSE',
  ACCEPTED_TO_OFFICE_TRANSIT_WAREHOUSE: 'ACCEPTED_AT_TRANSIT_WAREHOUSE',
  SEND_TO_SENDING_OFFICE: 'SENT_TO_SENDER_CITY',
  SEND_TO_RECIPIENT_OFFICE: 'SENT_TO_RECIPIENT_CITY',
  ENTERED_TO_DELIVERY_WAREHOUSE: 'ENTERED_TO_RECIPIENT_CITY_WAREHOUSE',
  ACCEPTED_AT_DELIVERY_WAREHOUSE: 'ACCEPTED_AT_RECIPIENT_CITY_WAREHOUSE',
  RETURNED_TO_DELIVERY_WAREHOUSE: 'RETURNED_TO_RECIPIENT_CITY_WAREHOUSE',
  ISSUED_FOR_DELIVERY: 'TAKEN_BY_COURIER',
  ENTERED_TO_WAREHOUSE_ON_DEMAND: 'ENTERED_TO_PICK_UP_POINT',
  ACCEPTED_AT_WAREHOUSE_ON_DEMAND: 'ACCEPTED_AT_PICK_UP_POINT',
};

const STATUS = new Map<string, ShipmentStatus | null>([
  ...BEFORE.map((c) => [c, null] as const),
  ...TAKEN.map((c) => [c, 'handed_over'] as const),
  ...ON_THE_WAY.map((c) => [c, 'in_transit'] as const),
  ...READY.map((c) => [c, 'ready_for_pickup'] as const),
  ...HANDED.map((c) => [c, 'delivered'] as const),
  ...FAILED.map((c) => [c, 'returning'] as const),
]);
/** Все коды из документации — для теста «каждый обработан» */
export const CDEK_CODES = [...STATUS.keys()];

/** Приложение 2: почему не вручили */
export const CDEK_REASONS: Record<string, string> = {
  1: 'неверный адрес',
  2: 'не дозвонились до получателя',
  3: 'адресат не проживает по этому адресу',
  4: 'вес отличается от заявленного',
  5: 'посылки фактически нет, есть только документы',
  6: 'дубль номера заказа',
  7: 'СДЭК не доставляет в этот город',
  8: 'упаковка повреждена при приёмке от отправителя',
  9: 'упаковка повреждена у перевозчика',
  10: 'упаковка повреждена на складе СДЭК или у курьера',
  11: 'получатель отказался без объяснения',
  12: 'получатель отказался: претензия к качеству',
  13: 'получатель отказался: не хватает вещей',
  14: 'получатель отказался: прислали не то',
  15: 'получатель отказался: не устроили сроки',
  16: 'получатель отказался: уже купил',
  17: 'получатель передумал',
  18: 'получатель отказался: ошибка в оформлении',
  19: 'получатель отказался: повреждена упаковка',
  20: 'вручена часть посылки',
  21: 'получатель отказался: нет денег',
  22: 'получатель отказался: вещь не подошла',
  23: 'истёк срок хранения',
  24: 'не прошла таможню',
  25: 'коммерческий груз',
  26: 'посылка утеряна',
  27: 'не востребована и утилизирована',
  31: 'возврат по запросу отправителя',
  32: 'возврат по запросу плательщика',
  33: 'нет сопроводительной накладной, возврат отправителю',
  34: 'истёк срок хранения',
};
/** Посылка назад уже не приедет: утеряна или утилизирована */
const GONE = ['26', '27'];
/** Вручена не вся посылка: невручённое едет обратно отдельным заказом */
export const PARTIAL = '20';

export type CdekReading = {
  /** null — до приёмки: статус отправления не меняется */
  status: ShipmentStatus | null;
  /** Код есть в справочнике */
  known: boolean;
  /** Причина словами; незнакомая — номером */
  reason: string | null;
};

export function readCdekStatus(code: string, reasonCode?: string | number | null): CdekReading {
  const own = ALIASES[code] ?? code;
  const key = reasonCode === null || reasonCode === undefined || reasonCode === '' ? null : String(reasonCode);
  const reason = key ? (CDEK_REASONS[key] ?? `причина СДЭК № ${key}`) : null;
  if (!STATUS.has(own)) return { status: null, known: false, reason };
  const status = STATUS.get(own)!;
  return { status: own === 'NOT_DELIVERED' && key && GONE.includes(key) ? 'lost' : status, known: true, reason };
}
