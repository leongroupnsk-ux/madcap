import { Injectable, Logger } from '@nestjs/common';
import { STAFF_EVENTS, canAccess, type StaffEvent } from '@aesculap/shared';
import { ACCESS_OPEN } from '../auth/access';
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
      where: { role: 'admin', deletedAt: null, blockedAt: null, ...ACCESS_OPEN },
      select: { id: true, email: true, staffRole: true, staffNotifications: { select: { mutedEvents: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const mine = staff.filter((u) => canAccess(u.staffRole, STAFF_EVENTS[event].area));
    const to = mine.filter((u) => !u.staffNotifications?.mutedEvents.includes(event));
    if (to.length) return to.map(({ id, email }) => ({ id, email }));
    // Общий ящик — почта того, кто этот сигнал выключил: письмо пришло бы ему же
    if (mine.some((u) => u.email.toLowerCase() === config.alertEmail?.trim().toLowerCase())) return [];
    return this.shared(event);
  }

  /** Общий ящик — только когда письмо не получил бы никто */
  private shared(event: StaffEvent): StaffRecipient[] {
    if (config.alertEmail) return [{ id: 'ALERT_EMAIL', email: config.alertEmail }];
    this.logger.warn(`«${STAFF_EVENTS[event].label}»: письмо получить некому — нет сотрудника с этим разделом и не задан ALERT_EMAIL`);
    return [];
  }

  /**
   * Письмо всем получателям события. Ошибок не бросает, как и later: то, о чём письмо, уже произошло. Кому не ушло, тем
   * StaffSignalsService дошлёт again — коротко и без данных покупателя: эта запись хранится в базе.
   */
  async send<K extends MailTemplateKey>(event: StaffEvent, key: K, vars: MailVars<K>, again: StaffSignalText) {
    const to = await this.recipients(event).catch((e: Error) => {
      this.logger.error(`получатели «${STAFF_EVENTS[event].label}»: ${e.message}`);
      return this.shared(event);
    });
    const sentTo: string[] = [];
    for (const r of to) if (await this.mail.later(key, r.email, vars)) sentTo.push(r.id);
    if (sentTo.length < to.length) await this.keep(event, again, sentTo).catch((e: Error) => this.logger.error(`«${again.title}» не дошлём: ${e.message}`));
  }

  /** Время у сигналов одного события не повторяется: занято — берём следующее */
  private async keep(event: StaffEvent, text: StaffSignalText, sentTo: string[]) {
    let at = Date.now();
    while (!(await this.prisma.staffSignal.createMany({ data: { event, until: new Date(at), ...text, sentTo }, skipDuplicates: true })).count) at++;
  }

  signal({ title, body, link }: StaffSignalText): MailVars<'staff.signal'> {
    return { title, body, link: `${config.webOrigin}${link}`, settingsUrl: `${config.webOrigin}/admin/security#notifications` };
  }
}
