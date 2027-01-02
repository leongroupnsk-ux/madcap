import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, UnauthorizedException } from '@nestjs/common';
import { UNDELIVERED_SHIPMENT } from '@aesculap/shared';
import type { ShipmentStatus, User } from '@prisma/client';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import { AlertService } from '../common/alert.service';
import { AuditService } from '../common/audit.service';
import { JobsService } from '../common/jobs.service';
import { MailTemplatesService } from '../common/mail-templates.service';
import { encryptPhotos } from '../common/photos-encrypt';
import { PrismaService } from '../common/prisma.service';
import { SettingsService } from '../common/settings.service';
import { StorageService } from '../common/storage.service';
import { config } from '../config';
import { OPEN_RETURNS } from '../orders/return-view';
import { ReviewsService } from '../reviews/reviews.service';

const DAY = 86400000;
/** Фото хранятся до отзыва согласия или 12 месяцев без активности (ТЗ §11) */
const PHOTO_RETENTION_DAYS = 365;
const IN_PROGRESS = ['new', 'confirmed', 'packed', 'handed_over', 'in_transit', 'ready_for_pickup'] as const;

/**
 * Права субъекта ПДн (152-ФЗ, ТЗ §11): выгрузка своих данных, удаление аккаунта с обезличиванием
 * (заказы остаются для бухучёта), автоудаление фото по сроку хранения.
 */
@Injectable()
export class PrivacyService implements OnApplicationBootstrap {
  private readonly logger = new Logger('Privacy');

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly mail: MailTemplatesService,
    private readonly jobs: JobsService,
    private readonly reviews: ReviewsService,
    private readonly settings: SettingsService,
    private readonly alerts: AlertService,
  ) {}

  async onApplicationBootstrap() {
    this.storage.onUnreadable = (reason) =>
      void this.alerts.send('Не открывается фото покупателя: проверьте PHOTO_KEYS', `Причина: ${reason}. Если ключ верный, испорчен сам файл. Сами файлы на месте: с верным ключом фото снова откроются.`);
    this.jobs.register('privacy.photos', async () => {
      await this.expirePhotos();
      await this.encryptPhotos();
    });
    await this.jobs.repeat('privacy.photos', DAY);
    // И сразу после запуска: сменили ключ, обновили сайт или вернули файлы из старой копии — до следующих суток не ждём
    if (!this.jobs.inline) void this.jobs.enqueue('privacy.photos', {}, { patient: true, once: 'privacy.photos' }).catch((e: Error) => this.logger.warn(`шифрование фото отложено до завтра: ${e.message}`));
  }

  /** Всё, что платформа хранит о пользователе, — одним JSON (ст. 14 152-ФЗ). */
  async export(userId: string) {
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        consents: { orderBy: { grantedAt: 'asc' } },
        buyerProfile: { include: { specialties: { include: { specialty: true } }, photos: true } },
        capsules: { include: { items: { include: { product: { select: { title: true } } } } } },
        addresses: true,
        stylistRequests: { orderBy: { createdAt: 'asc' } },
        premiumAnswers: true,
        premiumLeads: { orderBy: { createdAt: 'asc' }, include: { messages: { orderBy: { createdAt: 'asc' } } } },
        orders: { include: { shipments: { include: { items: true, returns: { orderBy: { createdAt: 'asc' } } } } }, orderBy: { createdAt: 'asc' } },
        sessions: { select: { createdAt: true, lastSeenAt: true, userAgent: true, ip: true } },
        reviews: { include: { product: { select: { title: true } } }, orderBy: { createdAt: 'asc' } },
        favorites: { include: { product: { select: { title: true } } }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!u) throw new NotFoundException();
    // Подписки «Сообщить о поступлении» — и сделанные гостем на тот же email
    const restock = await this.prisma.restockSubscription.findMany({
      where: { OR: [{ userId }, { email: u.email.toLowerCase() }] },
      include: { variant: { include: { color: true, product: { select: { title: true } } } } },
      orderBy: { createdAt: 'asc' },
    });
    const p = u.buyerProfile;
    const dress = p?.dressColorIds.length ? await this.prisma.color.findMany({ where: { id: { in: p.dressColorIds } }, select: { name: true } }) : [];
    return {
      exportedAt: new Date(),
      operator: config.brandName,
      // Сюда обращаются за файлами фото: в выгрузке их нет
      support: await this.settings.support(),
      account: { email: u.email, phone: u.phone, role: u.role, createdAt: u.createdAt, emailVerifiedAt: u.emailVerifiedAt, lastActiveAt: u.lastActiveAt, twoFactor: Boolean(u.totpEnabledAt), reviewInvites: !u.reviewInvitesOffAt },
      consents: u.consents.map((c) => ({ type: c.type, version: c.version, grantedAt: c.grantedAt, revokedAt: c.revokedAt, ip: c.ip })),
      profile: p && {
        gender: p.gender, name: p.name, age: p.age, heightCm: p.heightCm, weightKg: p.weightKg, sizeTop: p.sizeTop, sizeBottom: p.sizeBottom, sizeShoes: p.sizeShoes,
        skinTone: p.skinTone, hair: p.hair, eyes: p.eyes, colorType: p.colorType, bodyType: p.bodyType, budgetRange: p.budgetRange,
        dressCode: p.dressCode, dressColors: dress.map((c) => c.name),
        specialties: p.specialties.map((s) => s.specialty.name),
        photos: p.photos.map((ph) => ({ angle: ph.angle, uploadedAt: ph.createdAt, note: 'файл выдаётся по запросу в поддержку' })),
      },
      capsules: u.capsules.map((c) => ({ variant: c.variantNo, total: c.total / 100, builtAt: c.builtAt, items: c.items.map((i) => i.product?.title ?? null).filter(Boolean) })),
      addresses: u.addresses.map(({ userId: _u, id: _i, ...a }) => a),
      stylistRequests: u.stylistRequests.map((r) => ({ question: r.question, sharePhotos: r.sharePhotos, status: r.status, answer: r.answer, createdAt: r.createdAt, answeredAt: r.answeredAt })),
      premiumQuiz: u.premiumAnswers && { answers: u.premiumAnswers.answers, completedAt: u.premiumAnswers.completedAt },
      premiumLeads: u.premiumLeads.map((l) => ({
        no: l.no, name: l.name, phone: l.phone, contact: l.contact, status: l.status, capsule: l.capsule, createdAt: l.createdAt,
        telegramLinkedAt: l.telegramLinkedAt,
        // Переписка с менеджером (Telegram, заметки о WhatsApp); сотрудник не указывается
        messages: l.messages.map((m) => ({ direction: m.direction === 'incoming' ? 'от вас' : 'от менеджера', channel: m.channel, text: m.text, status: m.status, createdAt: m.createdAt })),
      })),
      orders: u.orders.map((o) => ({
        number: o.number, createdAt: o.createdAt, status: o.status, total: o.total / 100,
        recipient: { name: o.recipientName, phone: o.recipientPhone, email: o.recipientEmail },
        shipments: o.shipments.map((s) => ({ no: s.no, status: s.status, address: s.address, items: s.items.map((i) => ({ title: i.title, size: i.size, qty: i.qty, price: i.price / 100 })), returns: s.returns.map((r) => ({ createdAt: r.createdAt, kind: r.kind, reason: r.reason, status: r.status, amount: r.amount / 100, trackNo: r.trackNo })) })),
      })),
      reviews: u.reviews.map((r) => ({
        product: r.product.title, rating: r.rating, fit: r.fit, text: r.text, photos: r.photos.length, status: r.status, rejectReason: r.rejectReason,
        authorName: r.authorName, createdAt: r.createdAt, updatedAt: r.updatedAt, sellerReply: r.reply,
      })),
      favorites: u.favorites.map((f) => ({ product: f.product.title, addedAt: f.createdAt })),
      restockSubscriptions: restock.map((s) => ({
        product: s.variant.product.title, variant: [s.variant.color.name, s.variant.size, s.variant.heightRange].filter(Boolean).join(', '), email: s.email,
        consentAt: s.consentAt, createdAt: s.createdAt, notifiedAt: s.notifiedAt, cancelledAt: s.cancelledAt,
      })),
      sessions: u.sessions,
    };
  }

  /**
   * Удаление аккаунта (ТЗ §6.5, §11): профиль, фото, капсулы, адреса и корзина удаляются, учётная запись
   * обезличивается, заказы остаются для бухгалтерского учёта.
   */
  async deleteAccount(user: User, opts: { password?: string; byAdmin?: User }) {
    if (!opts.byAdmin) {
      if (!opts.password || !(await argon2.verify(user.passwordHash, opts.password).catch(() => false))) {
        throw new UnauthorizedException({ message: 'Неверный пароль', errors: { password: 'Неверный пароль' } });
      }
      // Владелец кабинета бывает и с ролью покупателя: без него кабинет остался бы ничьим. Покупатель, которого позвали в кабинет по ошибке, удаляется сам
      if (user.role !== 'buyer' || (await this.prisma.supplierMember.count({ where: { userId: user.id, role: 'owner' } }))) throw new ForbiddenException({ message: 'Аккаунт сотрудника поставщика удаляется через владельца кабинета или поддержку' });
    }
    const active = await this.prisma.shipment.count({
      where: {
        order: { userId: user.id },
        OR: [
          { status: { in: [...IN_PROGRESS] } },
          // Не вручён, а деньги ещё не вернули, или идёт возврат: покупателю надо писать
          { status: { in: UNDELIVERED_SHIPMENT as ShipmentStatus[] }, items: { some: { returnedQty: { lt: this.prisma.shipmentItem.fields.qty } } } },
          { returns: { some: { status: { in: OPEN_RETURNS } } } },
        ],
      },
    });
    if (active) throw new BadRequestException({ message: 'Есть заказы в пути или незаконченные возвраты. Удалить аккаунт можно после них.' });

    const now = new Date();
    // Список фото — после блокировки профиля: загрузка, которая успела раньше, попадёт в него, а не оставит файл без записи
    const [, photos] = await this.prisma.$transaction([
      this.prisma.$queryRaw`SELECT 1 FROM buyer_profiles WHERE "userId" = ${user.id}::uuid FOR UPDATE`,
      this.prisma.profilePhoto.findMany({ where: { profileId: user.id } }),
      this.prisma.buyerProfile.deleteMany({ where: { userId: user.id } }),
      this.prisma.capsule.deleteMany({ where: { userId: user.id } }),
      this.prisma.stylistRequest.deleteMany({ where: { userId: user.id } }),
      this.prisma.premiumAnswers.deleteMany({ where: { userId: user.id } }),
      // Переписка по заявкам удаляется каскадом вместе с заявками
      this.prisma.premiumLead.deleteMany({ where: { userId: user.id } }),
      this.prisma.cartItem.deleteMany({ where: { userId: user.id } }),
      // Сам заказ остаётся для учёта, а слова сотрудников о человеке — нет
      this.prisma.orderNote.deleteMany({ where: { order: { userId: user.id } } }),
      this.prisma.favorite.deleteMany({ where: { userId: user.id } }),
      this.prisma.restockSubscription.deleteMany({ where: { OR: [{ userId: user.id }, { email: user.email.toLowerCase() }] } }),
      this.prisma.address.deleteMany({ where: { userId: user.id } }),
      this.prisma.notification.deleteMany({ where: { userId: user.id } }),
      this.prisma.notificationSetting.deleteMany({ where: { userId: user.id } }),
      this.prisma.staffNotificationSetting.deleteMany({ where: { userId: user.id } }),
      this.prisma.supplierMember.deleteMany({ where: { userId: user.id } }),
      this.prisma.consent.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } }),
      this.prisma.user.update({
        where: { id: user.id },
        data: { email: `deleted-${user.id}@deleted.invalid`, passwordHash: `!${randomUUID()}`, phone: null, totpSecret: null, totpEnabledAt: null, deletedAt: now },
      }),
      // После аккаунта: в том же порядке эти строки занимает обычный запрос (SessionService.resolve)
      this.prisma.session.deleteMany({ where: { userId: user.id } }),
      this.prisma.authToken.deleteMany({ where: { userId: user.id } }),
    ]);
    // Неоплаченные заказы отменит таймер оплаты и вернёт резерв; файлы фото удаляем сразу.
    for (const ph of photos) await this.storage.remove(ph.storageKey).catch(() => undefined);
    // Отзывы остаются на витрине обезличенными («Покупатель», текст сохраняется), их фото удаляются
    const reviews = await this.reviews.anonymize(user.id);
    await this.audit.log(opts.byAdmin?.id ?? user.id, opts.byAdmin ? 'user.delete.admin' : 'user.delete', 'user', user.id, { photos: photos.length, reviews });
    await this.mail.later('privacy.account_deleted', user.email, {});
    return { ok: true };
  }

  /** Раз в сутки: фото пользователей без активности дольше 12 месяцев удаляются. */
  async expirePhotos(now = new Date()) {
    const stale = await this.prisma.profilePhoto.findMany({
      where: { profile: { user: { lastActiveAt: { lt: new Date(now.getTime() - PHOTO_RETENTION_DAYS * DAY) } } } },
      include: { profile: { include: { user: true } } },
      take: 1000,
    });
    const users = new Map<string, string>();
    for (const ph of stale) {
      await this.prisma.profilePhoto.delete({ where: { id: ph.id } });
      await this.storage.remove(ph.storageKey).catch(() => undefined);
      users.set(ph.profile.userId, ph.profile.user.email);
    }
    for (const [id, email] of users) {
      await this.audit.log(null, 'privacy.photos.expired', 'user', id);
      await this.mail.later('privacy.photos_deleted', email, {});
    }
    if (stale.length) this.logger.log(`Удалено фото по сроку хранения: ${stale.length}`);
    return { photos: stale.length, users: users.size };
  }

  /** При запуске и раз в сутки: фото, которые лежат открытыми или закрыты прежним ключом, закрываются текущим (common/photos-encrypt.ts). */
  async encryptPhotos(lostWaitMs?: number) {
    if (!config.photoKeys.length) return null;
    const r = await encryptPhotos(this.prisma, this.storage, lostWaitMs);
    if (r.encrypted) this.logger.log(`Зашифровано фото покупателей: ${r.encrypted}${r.lost ? `, из них без записи в базе: ${r.lost}` : ''}`);
    const [first] = r.failed;
    if (first) {
      this.logger.warn(`Не зашифрованы: ${r.failed.slice(0, 50).map((f) => `${f.photo} — ${f.reason}`).join('; ')}`);
      await this.alerts.send(`Не удалось зашифровать фото покупателей: ${r.failed.length}`, `Причина: ${first.reason}. Эти файлы остались как были, их имена — в журнале API. Повторим через сутки и при следующем запуске API.`);
    }
    return r;
  }
}
