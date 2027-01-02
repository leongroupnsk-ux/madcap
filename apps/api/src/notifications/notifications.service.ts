import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { NOTIFY_EVENTS, SUPPORT_PHRASE, supportLine, type NotifyEvent } from '@aesculap/shared';
import type { SupplierMemberRole, User } from '@prisma/client';
import { accessOpen } from '../auth/access';
import type { MailTemplateKey, MailVars } from '../common/mail-templates';
import { MailTemplatesService } from '../common/mail-templates.service';
import { PrismaService } from '../common/prisma.service';
import { RateLimitService } from '../common/rate-limit.service';
import { SettingsService } from '../common/settings.service';
import { config } from '../config';
import { TelegramService } from './telegram.service';

/** Кому из сотрудников поставщика интересно событие */
const ROLES: Record<NotifyEvent, SupplierMemberRole[]> = {
  order_paid: ['owner', 'warehouse'],
  order_overdue: ['owner', 'warehouse'],
  order_problem: ['owner', 'warehouse'],
  return: ['owner', 'warehouse'],
  capsule_zero_stock: ['owner', 'catalog', 'warehouse'],
  moderation: ['owner', 'catalog'],
  import_report: ['owner', 'catalog'],
  promotion: ['owner', 'catalog'],
  review: ['owner', 'catalog'],
  account: ['owner'],
};

/** mailed — об этом уже ушло отдельное письмо: копию колокольчика на почту не шлём */
export type NotifyPayload = { title: string; body?: string; link?: string; mailed?: boolean };

/**
 * Уведомления поставщику (ТЗ §7.9): запись в центр уведомлений всегда, email и Telegram —
 * по настройкам сотрудника. Ошибка канала не ломает бизнес-операцию.
 *
 * Заблокированному поставщику не пишем: кабинет закрыт, и ссылки из писем он не откроет. То, что должен сделать кто-то
 * другой, вызывающий код сообщает поддержке.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger('Notify');

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailTemplatesService,
    readonly telegram: TelegramService,
    private readonly limits: RateLimitService,
    private readonly platform: SettingsService,
  ) {}

  async notify(supplierId: string, event: NotifyEvent, p: NotifyPayload) {
    try {
      const members = await this.prisma.supplierMember.findMany({
        where: { supplierId, role: { in: ROLES[event] }, supplier: { status: { not: 'blocked' } }, user: { deletedAt: null, blockedAt: null } },
        include: { user: { include: { notificationSettings: { where: { supplierId } } } } },
      });
      // В письме контакты поддержки есть всегда, а в Telegram «напишите в поддержку» без адреса — тупик
      const support = SUPPORT_PHRASE.test(p.body ?? '') ? await this.platform.support() : null;
      for (const m of members) {
        await this.prisma.notification.create({ data: { userId: m.userId, supplierId, event, title: p.title, body: p.body ?? '', link: p.link } });
        const st = m.user.notificationSettings[0];
        if (st?.mutedEvents.includes(event)) continue;
        const url = p.link ? `${config.webOrigin}${p.link}` : '';
        if (!p.mailed && (st?.email ?? true)) {
          await this.mail.later('supplier.notification', m.user.email, { title: p.title, body: p.body, link: url });
        }
        // Чат подключал тот, кто пользовался аккаунтом. Пока кабинет для него закрыт, это мог быть не владелец почты
        if (st?.telegramChatId && accessOpen(m.user)) await this.telegram.later(st.telegramChatId, [p.title, p.body, support && supportLine(support), url].filter(Boolean).join('\n'));
      }
    } catch (e) {
      this.logger.error(`notify ${event}: ${(e as Error).message}`);
    }
  }

  /**
   * Важное о самом кабинете: письмо своим шаблоном каждому владельцу — в настройках его не выключить — и колокольчик.
   * bell = null — кабинет закрыт, колокольчик никто не увидит.
   */
  async tellOwners<K extends MailTemplateKey>(supplierId: string, key: K, vars: MailVars<K>, bell: NotifyPayload | null) {
    try {
      const owners = await this.prisma.supplierMember.findMany({ where: { supplierId, role: 'owner', user: { deletedAt: null, blockedAt: null } }, select: { user: { select: { email: true } } } });
      for (const o of owners) await this.mail.later(key, o.user.email, vars);
    } catch (e) {
      this.logger.error(`${key}: ${(e as Error).message}`);
    }
    if (bell) await this.notify(supplierId, 'account', { ...bell, mailed: true });
  }

  // ─── центр уведомлений ───────────────────────────────────────────────

  async list(user: User, supplierId: string) {
    const [items, unread] = await Promise.all([
      this.prisma.notification.findMany({ where: { userId: user.id, supplierId }, orderBy: { createdAt: 'desc' }, take: 30 }),
      this.prisma.notification.count({ where: { userId: user.id, supplierId, readAt: null } }),
    ]);
    return { unread, items: items.map((n) => ({ id: n.id, event: n.event, title: n.title, body: n.body, link: n.link, read: Boolean(n.readAt), createdAt: n.createdAt })) };
  }

  async markRead(user: User, supplierId: string, ids?: string[]) {
    await this.prisma.notification.updateMany({ where: { userId: user.id, supplierId, readAt: null, ...(ids ? { id: { in: ids } } : {}) }, data: { readAt: new Date() } });
    return this.list(user, supplierId);
  }

  // ─── настройки ───────────────────────────────────────────────────────

  async settings(user: User, supplierId: string) {
    const st = await this.prisma.notificationSetting.findUnique({ where: { userId_supplierId: { userId: user.id, supplierId } } });
    return {
      email: st?.email ?? true,
      telegramLinked: Boolean(st?.telegramChatId),
      telegramBot: config.telegram.username || null,
      telegramEnabled: this.telegram.enabled,
      mutedEvents: st?.mutedEvents ?? [],
      events: Object.entries(NOTIFY_EVENTS).map(([id, label]) => ({ id, label })),
    };
  }

  async saveSettings(user: User, supplierId: string, input: { email: boolean; mutedEvents: string[] }) {
    await this.prisma.notificationSetting.upsert({
      where: { userId_supplierId: { userId: user.id, supplierId } },
      update: { email: input.email, mutedEvents: input.mutedEvents },
      create: { userId: user.id, supplierId, email: input.email, mutedEvents: input.mutedEvents },
    });
    return this.settings(user, supplierId);
  }

  async linkTelegram(user: User, supplierId: string, code: string) {
    // Код из 6 цифр: без лимита его можно подобрать и привязать чужой чат
    await this.limits.hit('tg-link', user.id, 5, 900);
    const chatId = await this.telegram.redeem(code);
    if (!chatId) throw new BadRequestException({ message: 'Код не найден или устарел — напишите боту /start ещё раз', errors: { code: 'Неверный код' } });
    await this.prisma.notificationSetting.upsert({
      where: { userId_supplierId: { userId: user.id, supplierId } },
      update: { telegramChatId: chatId },
      create: { userId: user.id, supplierId, telegramChatId: chatId },
    });
    await this.telegram.send(chatId, `Готово: уведомления кабинета поставщика ${config.brandName} будут приходить сюда.`);
    return this.settings(user, supplierId);
  }

  async unlinkTelegram(user: User, supplierId: string) {
    await this.prisma.notificationSetting.updateMany({ where: { userId: user.id, supplierId }, data: { telegramChatId: null } });
    return this.settings(user, supplierId);
  }
}
