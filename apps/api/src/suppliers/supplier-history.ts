import { MEMBER_ROLE_LABEL, SUPPLIER_STATUS_LABEL, percentRu, vatLabel, type SupplierMemberRole, type SupplierStatusId } from '@aesculap/shared';
import type { Prisma } from '@prisma/client';

type Terms = { commissionBp: number; vatCode: number };
type Data = Record<string, unknown>;

/** Что изменилось в условиях — словами: одни и те же строки видят поставщик в письме и владелец в истории */
export const termsChanges = (from: Terms, to: Terms) => [
  ...(from.commissionBp !== to.commissionBp ? [`Комиссия площадки: ${percentRu(from.commissionBp)} → ${percentRu(to.commissionBp)}`] : []),
  ...(from.vatCode !== to.vatCode ? [`НДС в чеках: ${vatLabel(from.vatCode)} → ${vatLabel(to.vatCode)}`] : []),
];

export const REQUISITES_LABEL = { legalName: 'Юрлицо', inn: 'ИНН', kpp: 'КПП', contactName: 'Контакт', contactPhone: 'Телефон', contactEmail: 'Email' } as const;
export type RequisitesField = keyof typeof REQUISITES_LABEL;

const str = (v: unknown) => (typeof v === 'string' && v ? v : 'не указано');

/** Действия с поставщиком словами: название и подробности. Записи прежних версий бывают без from/to */
const HISTORY: Record<string, { title: string; text?: (d: Data) => string }> = {
  'supplier.approve': { title: 'Заявка одобрена, кабинет открыт' },
  'supplier.status': {
    title: 'Статус',
    text: (d) => [`${SUPPLIER_STATUS_LABEL[d.from as SupplierStatusId]} → ${SUPPLIER_STATUS_LABEL[d.to as SupplierStatusId]}`, d.reason && `Причина: ${String(d.reason)}`].filter(Boolean).join('. '),
  },
  'supplier.terms': { title: 'Условия', text: (d) => termsChanges(d.from as Terms, d.to as Terms).join('; ') },
  'supplier.requisites': {
    title: 'Реквизиты и контакты',
    text: (d) => Object.entries(REQUISITES_LABEL).filter(([k]) => k in (d.to as Data)).map(([k, label]) => `${label}: ${str((d.from as Data)[k])} → ${str((d.to as Data)[k])}`).join('; '),
  },
  'supplier.payouts.activate': { title: 'Выплаты подключены', text: (d) => `ID получателя ЮKassa: ${d.to ? `${str(d.from)} → ${str(d.to)}` : str(d.accountId)}` },
  'supplier.payout_details': { title: 'Поставщик сменил реквизиты выплат', text: (d) => `ИНН ${str(d.inn)}, счёт ${str(d.account)}, БИК ${str(d.bik)}` },
  'supplier.settings': { title: 'Поставщик сохранил профиль и склад' },
  'supplier.member.invite': { title: 'Поставщик добавил сотрудника', text: (d) => `${str(d.email)}, ${MEMBER_ROLE_LABEL[d.role as SupplierMemberRole] ?? ''}` },
  'supplier.member.remove': { title: 'Поставщик удалил сотрудника' },
  'supplier.member.invite_resend': { title: 'Приглашение отправлено ещё раз', text: (d) => str(d.email) },
  'auth.2fa.reset': { title: 'Сброшен код входа сотрудника', text: (d) => str(d.email) },
};
/** Только перемены у самого поставщика: загрузки фида и печать накладных вытеснили бы их из последних записей */
export const HISTORY_ACTIONS = Object.keys(HISTORY);

export const historyLine = (action: string, data: Prisma.JsonValue) => {
  const h = HISTORY[action]!;
  return { title: h.title, text: (data && h.text?.(data as Data)) || null };
};
