import { maskAccount, type PayoutDetailsInput } from '@aesculap/shared';
import type { PayoutRequest, Prisma, Supplier } from '@prisma/client';

type Request = PayoutRequest & { createdBy: { email: string } | null };
/** Заявка, которая ждёт проверки, и кто её прислал */
export const PENDING_REQUEST = { where: { status: 'pending' }, include: { createdBy: { select: { email: true } } } } satisfies Prisma.Supplier$payoutRequestsArgs;

/** Действующие реквизиты в том же виде, что и в заявке */
export const checked = (s: Supplier): PayoutDetailsInput => ({ legalName: s.payoutLegalName ?? '', inn: s.payoutInn ?? '', account: s.payoutAccount ?? '', bik: s.payoutBik ?? '' });

/** Проверенный счёт на экранах — только последние цифры */
export const checkedView = (s: Supplier) => (s.payoutAccount ? { ...checked(s), account: maskAccount(s.payoutAccount)! } : null);

export const requestView = (r: Request) => ({
  id: r.id, legalName: r.legalName, inn: r.inn, bik: r.bik, account: maskAccount(r.account)!, sentAt: r.createdAt, author: r.createdBy?.email ?? null,
});

/** То же для проверяющего. changed — что отличается от действующих: по скрытым номерам не понять, у разных счетов последние цифры бывают одинаковыми */
export const reviewView = (s: Supplier & { payoutRequests: Request[] }) => {
  const [r] = s.payoutRequests;
  const was = checked(s);
  return r ? { ...requestView(r), changed: s.payoutAccount ? (Object.keys(was) as (keyof PayoutDetailsInput)[]).filter((k) => was[k] !== r[k]) : [] } : null;
};
