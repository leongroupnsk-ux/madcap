import { Injectable, Logger } from '@nestjs/common';
import type { StaffEvent } from '@aesculap/shared';
import { config } from '../config';
import { MailTemplatesService } from './mail-templates.service';
import { StaffMailService } from './staff-mail.service';

/**
 * Сообщения о том, что требует человека (ТЗ §11). Технические — падение вебхука оплаты, расхождения сверки — на ALERT_EMAIL.
 * О заказе или возврате (staff) — сотрудникам, которым открыт этот раздел; link — куда идти в админке.
 * Одинаковую тему не повторяем 10 минут, чтобы не завалить почту.
 */
@Injectable()
export class AlertService {
  private readonly logger = new Logger('Alert');
  private readonly last = new Map<string, number>();

  constructor(
    private readonly mail: MailTemplatesService,
    private readonly staff: StaffMailService,
  ) {}

  async send(subject: string, text: string, staff?: { event: StaffEvent; link: string }) {
    if (staff) this.logger.log(subject);
    else this.logger.error(`${subject}\n${text}`);
    if (!staff && !config.alertEmail) return;
    const now = Date.now();
    if ((this.last.get(subject) ?? 0) > now - 600_000) return;
    this.last.set(subject, now);
    const signal = staff && { title: subject, body: text, link: staff.link };
    if (signal) await this.staff.send(staff.event, 'staff.signal', this.staff.signal(signal), signal);
    else await this.mail.later('system.alert', config.alertEmail, { subject, text });
  }
}
