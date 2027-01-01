import { Injectable, Logger } from '@nestjs/common';
import { STAFF_EVENTS, canAccess, type StaffEvent } from '@aesculap/shared';
import { config } from '../config';
import type { MailTemplateKey, MailVars } from './mail-templates';
import { MailTemplatesService } from './mail-templates.service';
import { PrismaService } from './prisma.service';

/** id — сотрудник; у общего ящика его нет, там ALERT_EMAIL */
export type StaffRecipient = { id: string; email: string };
/** link — путь в админке: «/admin/orders/100123» */
export type StaffSignalText = { title: string; body: string; link: string };

/** Письма сотрудникам админки: получает каждый, кому открыт раздел события и кто не выключил его у себя */
@Injectable()
export class StaffMailService {
  private readonly logger = new Logger('StaffMail');

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailTemplatesService,
  ) {}

  /** Считаем при каждой отправке: роль могли сменить, доступ отозвать. Email не подтверждён — приглашение не принято, и в адресе может быть опечатка */
  async recipients(event: StaffEvent): Promise<StaffRecipient[]> {
    const staff = await this.prisma.user.findMany({
      where: { role: 'admin', deletedAt: null, blockedAt: null, emailVerifiedAt: { not: null } },
      select: { id: true, email: true, staffRole: true, staffNotifications: { select: { mutedEvents: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const to = staff.filter((u) => canAccess(u.staffRole, STAFF_EVENTS[event].area) && !u.staffNotifications?.mutedEvents.includes(event));
    return to.length ? to.map(({ id, email }) => ({ id, email })) : this.shared(event);
  }

  /** Общий ящик — только когда письмо не получил бы никто */
  private shared(event: StaffEvent): StaffRecipient[] {
    if (config.alertEmail) return [{ id: 'ALERT_EMAIL', email: config.alertEmail }];
    this.logger.warn(`«${STAFF_EVENTS[event].label}»: письмо получить некому — нет сотрудника с этим разделом и не задан ALERT_EMAIL`);
    return [];
  }

  /** Письмо всем получателям события. Ошибок не бросает, как и later: то, о чём письмо, уже произошло */
  async send<K extends MailTemplateKey>(event: StaffEvent, key: K, vars: MailVars<K>) {
    const to = await this.recipients(event).catch((e: Error) => {
      this.logger.error(`получатели «${STAFF_EVENTS[event].label}»: ${e.message}`);
      return this.shared(event);
    });
    for (const r of to) await this.mail.later(key, r.email, vars);
  }

  signal({ title, body, link }: StaffSignalText): MailVars<'staff.signal'> {
    return { title, body, link: `${config.webOrigin}${link}`, settingsUrl: `${config.webOrigin}/admin/security#notifications` };
  }
}
