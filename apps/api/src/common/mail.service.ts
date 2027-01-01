import { Injectable, Logger } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
import { config } from '../config';
import { ExternalRefused, ExternalUnavailable } from './external';
import { mailHtml } from './mail-html';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  /** Адреса других сайтов, которые подставили мы сами: в письме они станут ссылками (mail-html.ts) */
  links?: string[];
  /** Куда уйдёт ответ на письмо; не задан — на MAIL_FROM */
  replyTo?: string;
  /** Дополнительные заголовки: List-Unsubscribe у рассылок */
  headers?: Record<string, string>;
}

/** Почтовый сервер отказал из-за самого адреса (нет такого ящика): повторять бесполезно */
export class MailRejected extends Error {}

type SmtpError = Error & { code?: string; command?: string; responseCode?: number; response?: string };

/**
 * Что значит отказ почты. Отвергнутый адресат — MailRejected. Сервер не принял именно это письмо (переполнен ящик, не
 * понравился текст или отправитель) — ExternalRefused: повторим позже, а рассылка идёт дальше к остальным. Всё прочее —
 * нет связи, не подошёл пароль, отвергнут наш адрес отправителя — касается всей почты: ExternalUnavailable.
 */
export function mailError(err: SmtpError): Error {
  const code = err.responseCode ?? 0;
  // 5.7.x — запрет по правилам сервера («relay denied», отправитель заблокирован), а не отсутствие ящика
  const policy = /\b5\.7\.\d+|relay|blocked|spam/i.test(err.response ?? '');
  if (err.code === 'EENVELOPE' && ((err.command === 'RCPT TO' && code >= 500 && !policy) || /^Invalid recipient/.test(err.message))) return new MailRejected(err.message);
  const aboutThisMail = (err.command === 'RCPT TO' || err.code === 'EMESSAGE') && code >= 400 && code !== 421;
  if (aboutThisMail) return new ExternalRefused('Письмо не принято почтовым сервером', code, `почта: ${err.message}`);
  return new ExternalUnavailable('Письмо не отправлено: почтовый сервис недоступен', `почта: ${err.message}`);
}

/** Почта: в dev и тестах письма пишутся в лог (MAIL_DRIVER=console), в бою — SMTP транзакционного сервиса (SMTP_URL). */
@Injectable()
export class MailService {
  private readonly logger = new Logger('Mail');
  readonly sent: Mail[] = [];
  private transport?: Transporter;

  async send(mail: Mail): Promise<void> {
    if (config.mailDriver === 'console') {
      this.sent.push(mail);
      this.logger.log(`→ ${mail.to} · ${mail.subject}\n${mail.text}`);
      return;
    }
    if (config.mailDriver !== 'smtp' || !config.smtpUrl) throw new Error(`Почта не настроена: MAIL_DRIVER=${config.mailDriver}`);
    // Пределы ожидания: у nodemailer по умолчанию соединение ждут 2 минуты, а ответа — 10
    this.transport ??= createTransport({ url: config.smtpUrl, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000, dnsTimeout: 10_000 });
    // Автоответчики («я в отпуске») на письма с такой пометкой не отвечают: иначе ответы завалили бы ящик поддержки
    const headers = mail.replyTo ? { 'Auto-Submitted': 'auto-generated', ...mail.headers } : mail.headers;
    try {
      await this.transport.sendMail({ from: config.mailFrom, to: mail.to, replyTo: mail.replyTo, subject: mail.subject, text: mail.text, html: mailHtml(mail.text, { brand: config.brandName, site: config.webOrigin, links: mail.links }), headers });
    } catch (e) {
      throw mailError(e as SmtpError);
    }
  }
}
