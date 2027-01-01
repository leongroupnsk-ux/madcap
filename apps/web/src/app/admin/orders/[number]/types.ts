import type { ReturnKind, ReturnMethod } from '@aesculap/shared';

export type Item = { id: string; title: string; sku: string; size: string; color: string; price: number; qty: number; returnedQty: number; image: string | null };
export type ReturnRow = {
  id: string; status: string; kind: ReturnKind; amount: number; withDelivery: boolean; reason: string; rejectReason: string | null; disputeReason: string | null; method: ReturnMethod | null; address: string | null; note: string | null;
  trackNo: string | null; createdAt: string; sentAt: string | null; receivedAt: string | null; moneyUntil: string; canReceive: boolean; items: { itemId: string; qty: number; title: string }[];
  /** Отказала поддержка. sendBack — вещь должна вернуться покупателю, sendBackBySupport — поставщик заблокирован, договаривается поддержка, paidApart — деньги за неё вернули без этой заявки */
  final: boolean; sendBack: boolean; sendBackBySupport: boolean; paidApart: boolean;
};
/** Адрес курьерской доставки по полям */
export type Place = { street: string; flat: string; entrance: string; floor: string; intercom: string; comment: string };
export type Shipment = {
  no: number; supplierId: string; supplier: string; supplierContact: { name: string | null; phone: string | null; status: string }; status: string; deliveryType: string; address: string; entrance: string | null; comment: string | null;
  canEditAddress: boolean; cityCode: number; pvzCode: string | null; place: Place | null;
  shipBy: string | null; handedOver: boolean; partialOpen: boolean; returnAddress: string; trackNo: string | null; cdekUuid: string | null; goodsTotal: number; deliveryPrice: number; commission: number;
  items: Item[]; events: { status: string; note: string | null; at: string }[]; payouts: { kind: string; amountGoods: number; commission: number; transferred: number; createdAt: string }[];
  returns: ReturnRow[];
};
export type Order = {
  number: string; status: string; paymentStatus: string; paymentId: string | null; paymentMethod: string | null; settlement: 'split' | 'registry'; createdAt: string; paidAt: string | null; expiresAt: string; cancelReason: string | null;
  goodsTotal: number; deliveryTotal: number; total: number; customer: { email: string; name: string; phone: string; recipientEmail: string; deleted: boolean };
  canEditRecipient: boolean; canEditEmail: boolean; canNote: boolean; premiumLeadId: string | null;
  notes: { id: string; text: string; at: string; author: string }[];
  letters: { id: string; no: number | null; title: string; at: string }[];
  log: { id: string; at: string; who: string; no: number | null; title: string; text: string }[];
  refunds: { id: string; amount: number; reason: string; status: string; providerRefundId: string | null; lastError: string | null; nextAttemptAt: string | null; createdAt: string; held: boolean }[]; shipments: Shipment[];
};
