import type { Prisma } from '@prisma/client';
import { PENDING_REVISION } from '../products/moderation-rules';

const UNREAD = { direction: 'incoming', readAt: null } satisfies Prisma.PremiumLeadMessageWhereInput;

/**
 * Что в разделах админки ждёт сотрудника. Условие одно на раздел, счётчик в меню, главную и письмо-сигнал: иначе в меню
 * было бы одно число, а в разделе другое. Проблемные заказы — там же, где их список (orders/return-view.ts, problemWhere).
 */
export const WAITING = {
  application: { status: 'new' },
  product: { moderationStatus: 'pending' },
  revision: PENDING_REVISION,
  content: { status: 'pending' },
  review: { status: 'pending' },
  stylist: { status: 'open' },
  promotion: { status: 'pending' },
  /** Заблокированному выплаты не подключают: вернут доступ — он снова в очереди */
  requisites: { status: 'pending', supplier: { status: { not: 'blocked' } } },
  /** Новая заявка с двумя непрочитанными сообщениями ждёт один раз, а не три */
  lead: { OR: [{ status: 'new' }, { messages: { some: UNREAD } }] },
  leadMessage: UNREAD,
} satisfies {
  application: Prisma.SupplierApplicationWhereInput;
  product: Prisma.ProductWhereInput;
  revision: Prisma.ProductRevisionWhereInput;
  content: Prisma.ArticleWhereInput & Prisma.CollectionWhereInput;
  review: Prisma.ReviewWhereInput;
  stylist: Prisma.StylistRequestWhereInput;
  promotion: Prisma.PromotionProductWhereInput;
  requisites: Prisma.PayoutRequestWhereInput;
  lead: Prisma.PremiumLeadWhereInput;
  leadMessage: Prisma.PremiumLeadMessageWhereInput;
};
