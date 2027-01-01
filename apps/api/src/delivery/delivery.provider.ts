import type { ShipmentStatus } from '@prisma/client';

export type City = { code: number; city: string; region: string };
export type Point = { code: string; name: string; address: string; workTime: string; lat: number; lon: number; reception: boolean };
/** value — объявленная ценность в копейках: с неё СДЭК берёт страховой сбор */
export type Parcel = { weightG: number; lengthCm: number; widthCm: number; heightCm: number; value: number };
/** Цена — в копейках, вместе со страховым сбором и НДС; сроки — в календарных днях */
export type Quote = { type: 'pvz' | 'courier'; tariffCode: number; price: number; periodMin: number; periodMax: number };

/** Кому и куда везти — эту часть заказа можно менять, пока СДЭК не принял посылку */
export type DeliveryDestination = {
  to: { type: 'pvz' | 'courier'; cityCode: number; pvzCode?: string | null; address?: string };
  /** Что курьеру нужно знать, чтобы войти: домофон, пожелания покупателя */
  comment?: string;
  recipient: { name: string; phone: string; email: string };
};

export type CreateDeliveryOrder = DeliveryDestination & {
  /** Наш номер отправления: «100001-2» */
  number: string;
  tariffCode: number;
  /** Пункт СДЭК, куда поставщик сдаёт посылку */
  shipmentPoint: string;
  seller: { name: string; inn: string; phone: string };
  parcel: Parcel;
  items: { name: string; sku: string; price: number; qty: number; weightG: number }[];
};

export type DeliveryOrderState = {
  trackNo: string | null;
  statusCode: string | null;
  status: ShipmentStatus | null;
  statusName: string | null;
  /** Код не из справочника: что он значит, решает человек */
  unknown?: boolean;
  /** Почему не вручили — словами */
  reason?: string | null;
  /** Вручена только часть посылки */
  partial?: boolean;
  /** Когда СДЭК принял посылку; пусто — ещё не принял или время не сообщил */
  acceptedAt?: Date | null;
  /** До какого дня посылка бесплатно ждёт в пункте выдачи */
  keepUntil?: Date | null;
  /** Невручённая посылка едет назад отдельным заказом СДЭК */
  returnUuid?: string | null;
};

/** Итог удаления: removed — заказа больше нет, pending — СДЭК ещё думает, taken — посылка уже принята, удалить нельзя */
export type DeliveryOrderRemoval = 'removed' | 'pending' | 'taken';

/** Проверка заказа СДЭК идёт уже после ответа на создание: pending — ещё не закончена */
export type DeliveryOrderCheck = { state: 'ok' | 'pending' } | { state: 'invalid'; reason: string };

/**
 * Итог правки: pending — СДЭК ещё думает, taken — посылка уже принята, gone — заказа больше нет,
 * moved — правка прошла, но СДЭК сам выбрал другой пункт: этот посылку не примет.
 */
export type DeliveryOrderUpdate = { state: 'updated' | 'pending' | 'taken' | 'gone' } | { state: 'invalid'; reason: string } | { state: 'moved'; point: string };

/** Ошибки методов: ExternalUnavailable — итог неизвестен (таймаут, 5xx, мусор в ответе), ExternalRefused — явный отказ. */
export interface DeliveryProvider {
  readonly name: 'fake' | 'cdek';
  cities(query: string): Promise<City[]>;
  points(cityCode: number): Promise<Point[]>;
  quote(fromCityCode: number, toCityCode: number, parcel: Parcel): Promise<Quote[]>;
  createOrder(input: CreateDeliveryOrder): Promise<{ uuid: string }>;
  /** Итог проверки созданного заказа; ждёт её недолго */
  checkOrder(uuid: string): Promise<DeliveryOrderCheck>;
  /** Заменить получателя и адрес. Повторять безопасно: уходит всё целиком, а не только изменённое */
  updateOrder(uuid: string, input: DeliveryDestination): Promise<DeliveryOrderUpdate>;
  /** Удалить заказ — можно, пока СДЭК не принял посылку. Уже удалённый — тоже removed */
  deleteOrder(uuid: string): Promise<DeliveryOrderRemoval>;
  /** Заказ по нашему номеру отправления — если ответ на создание не дошёл; null — такого нет */
  findOrder(number: string): Promise<string | null>;
  getOrder(uuid: string): Promise<DeliveryOrderState>;
  /** PDF накладной (waybill) или этикеток (barcode) */
  print(uuid: string, kind: 'waybill' | 'barcode'): Promise<Buffer>;
}

export const DELIVERY_PROVIDER = Symbol('DELIVERY_PROVIDER');
