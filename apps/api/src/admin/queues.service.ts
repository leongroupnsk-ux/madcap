import { Injectable } from '@nestjs/common';
import { STAFF_BADGES, canAccess, type StaffBadge } from '@aesculap/shared';
import type { User } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { WAITING } from '../common/waiting';
import { problemWhere } from '../orders/return-view';

export const BADGES_CACHE_KEY = 'admin:badges:v1';
/** Меню спрашивают с каждой открытой страницы админки: на всех сотрудников — один расчёт в 15 секунд */
const CACHE_TTL = 15;

/** Сколько ждёт решения в каждом разделе админки — для меню и главной. Условия — те же, что у самих разделов */
@Injectable()
export class QueuesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async counts(now = new Date()): Promise<Record<StaffBadge, number>> {
    const db = this.prisma;
    const [orders, applications, products, revisions, articles, collections, reviews, stylist, premium, promotions, payouts] = await Promise.all([
      db.order.count({ where: { shipments: { some: problemWhere(db, now) } } }),
      db.supplierApplication.count({ where: WAITING.application }),
      db.product.count({ where: WAITING.product }),
      db.productRevision.count({ where: WAITING.revision }),
      db.article.count({ where: WAITING.content }),
      db.collection.count({ where: WAITING.content }),
      db.review.count({ where: WAITING.review }),
      db.stylistRequest.count({ where: WAITING.stylist }),
      db.premiumLead.count({ where: WAITING.lead }),
      db.promotionProduct.count({ where: WAITING.promotion }),
      db.payoutRequest.count({ where: WAITING.requisites }),
    ]);
    return { orders, applications, moderation: products + revisions, content: articles + collections, reviews, stylist, premium, promotions, payouts };
  }

  /** Счётчики разделов, открытых сотруднику. fresh — он только что что-то решил: прежнее число показало бы, что ничего не изменилось */
  async badges(user: User, fresh = false) {
    let all = fresh ? undefined : await this.redis.cacheGet<Record<StaffBadge, number>>(BADGES_CACHE_KEY);
    if (!all) {
      all = await this.counts();
      await this.redis.cacheSet(BADGES_CACHE_KEY, all, CACHE_TTL);
    }
    return Object.fromEntries(Object.entries(all).filter(([id]) => canAccess(user.staffRole, STAFF_BADGES[id as StaffBadge])));
  }
}
