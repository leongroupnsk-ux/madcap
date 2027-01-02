import type { SupplierMemberRole, SupplierStatusId } from '@aesculap/shared';
import type { Bank, PayoutRequest } from '@/components/admin/PayoutReview';

export type PayoutStatus = 'not_connected' | 'in_review' | 'active';
export const PAYOUT_LABEL: Record<PayoutStatus, string> = { active: 'Выплаты подключены', in_review: 'Реквизиты на проверке', not_connected: 'Выплаты не подключены' };

/** overdue — отправления с просроченным сроком, returns — возвраты, где ход за поставщиком */
export type Counters = { onSale: number; published: number; moderation: number; inWork: number; overdue: number; returns: number };

export type Card = {
  id: string; legalName: string; inn: string; kpp: string; status: SupplierStatusId; statusReason: string | null; statusAt: string | null; createdAt: string; appliedAt: string | null;
  contact: { name: string; phone: string; email: string };
  /** У поставщика есть заказы: ИНН уже в чеках и отчётах */
  innLocked: boolean;
  terms: { commissionBp: number; vatCode: number };
  payoutStatus: PayoutStatus;
  hiddenByPayouts: boolean;
  warehouse: { address: string; cityCode: number | null; shipDays: number; shipmentPoint: string; returnAddress: string };
  counters: Counters;
  /** null — раздел выплат роли не открыт */
  payout: {
    accountId: string | null; requestedAt: string | null; details: Bank | null; request: PayoutRequest | null;
    month: { goods: number; commission: number; transferred: number };
  } | null;
  members: {
    userId: string; email: string; role: SupplierMemberRole; lastActiveAt: string | null; twoFactor: boolean; /** Код можно сбросить: он включён, это не вы, и вы владелец площадки */ canResetCode: boolean; blocked: boolean; blockReason: string | null; invite: 'none' | 'sent' | 'expired' | null;
  }[];
  catalog: { feed: string | null; feedPaused: boolean; feedFailures: number; feedAt: string | null; apiKeys: number };
  /** null — историю видит только владелец */
  history: { id: string; at: string; actor: string; title: string; text: string | null }[] | null;
  can: { pause: boolean; terms: boolean; orders: boolean; payouts: boolean; moderation: boolean; users: boolean };
};

/** Сколько чего затронет смена статуса */
export type Impact = {
  status: SupplierStatusId; onSale: number; ready: number; hiddenByPayouts: boolean; unpaid: number; fresh: { count: number; sum: number }; toShip: number; onTheWay: number;
  returns: number; requested: number; toSendBack: number; registry: number; formed: number; owners: number;
};
