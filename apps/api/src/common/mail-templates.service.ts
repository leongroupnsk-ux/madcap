import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { supportLine, type MailTemplateSaveInput } from '@aesculap/shared';
import type { User } from '@prisma/client';
import { config } from '../config';
import { AuditService } from './audit.service';
import { bareUrl } from './mail-html';
import { MAIL_TEMPLATES, GLOBAL_VARS, renderTemplate, validateTemplate, type MailTemplateDef, type MailTemplateKey, type MailVars } from './mail-templates';
import { reasonOf } from './external';
import { JobsService } from './jobs.service';
import { MailRejected, MailService, type Mail } from './mail.service';
import { PrismaService } from './prisma.service';
import { SettingsService } from './settings.service';

/** Повторы письма: через 30 с, минуту, 2, 4 … — всего около часа */
const MAIL_ATTEMPTS = 8;
const MAIL_BACKOFF_MS = 30_000;

type Vars = Record<string, string | number | null | undefined>;

const isKey = (k: string): k is MailTemplateKey => Object.prototype.hasOwnProperty.call(MAIL_TEMPLATES, k);

/**
 * Письма через реестр шаблонов: текст по умолчанию — из кода (mail-templates.ts), переопределение — из
 * таблицы mail_templates. Переопределения читаются целиком (их единицы) с кэшем в процессе на 30 секунд;
 * в процессе, который сохранил шаблон, кэш сбрасывается сразу.
 */
@Injectable()
export class MailTemplatesService implements OnModuleInit {
  private readonly logger = new Logger('MailTemplates');
  private cache: { value: Map<string, { subject: string; text: string; updatedAt: Date }>; until: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
    private readonly settings: SettingsService,
  ) {}

  onModuleInit() {
    this.jobs.register('mail.send', (m: Mail) => this.deliver(m), { lane: 'mail' });
  }

  private async deliver(m: Mail) {
    try {
      await this.mail.send(m);
    } catch (e) {
      // Записи о письме в очереди не остаётся — по журналу видно, какое не ушло и почему
      this.logger.warn(`«${m.subject}»: ${e instanceof MailRejected ? 'адрес не принят: ' : ''}${reasonOf(e)}`);
      if (!(e instanceof MailRejected)) throw e;
    }
  }

  invalidate() {
    this.cache = null;
  }

  private async overrides() {
    if (this.cache && this.cache.until > Date.now()) return this.cache.value;
    const rows = await this.prisma.mailTemplate.findMany();
    const value = new Map(rows.filter((r) => isKey(r.key)).map((r) => [r.key, { subject: r.subject, text: r.text, updatedAt: r.updatedAt }]));
    this.cache = { value, until: Date.now() + 30_000 };
    return value;
  }

  private globals() {
    return { brand: config.brandName, site: config.webOrigin };
  }

  /** Тема и текст письма K с подстановкой переменных */
  async render<K extends MailTemplateKey>(key: K, vars: MailVars<K>) {
    const d = MAIL_TEMPLATES[key] as MailTemplateDef;
    const o = (await this.overrides()).get(key);
    return this.fill({ subject: o?.subject ?? d.subject, text: o?.text ?? d.text }, vars as Vars);
  }

  /** links — адреса, которым можно верить: из переменных-ссылок и из самого текста шаблона, его пишет владелец. Имена, причины и сообщения людей сюда не входят */
  private fill(t: { subject: string; text: string }, vars: Vars): Pick<Mail, 'subject' | 'text' | 'links'> {
    const links = [...Object.entries(vars).filter(([name]) => /^link$|Url$/.test(name)).map(([, v]) => String(v ?? '')), ...(t.text.match(/https?:\/\/[^\s<>"«»{}]+/g) ?? []).map(bareUrl)].filter((u) => /^https?:\/\//.test(u));
    return { ...renderTemplate(t.subject, t.text, { ...this.globals(), ...vars }), ...(links.length ? { links } : {}) };
  }

  /**
   * Контакты поддержки под письмом и адрес для ответа. Добавляем здесь, а не в тексты шаблонов: переопределённые владельцем
   * тексты их бы не получили. Контакты не заданы или письмо своим сотрудникам — письмо остаётся как есть.
   */
  private async signed(key: MailTemplateKey, letter: Pick<Mail, 'subject' | 'text' | 'links'>): Promise<Pick<Mail, 'subject' | 'text' | 'links' | 'replyTo'>> {
    const { internal, secretLink } = MAIL_TEMPLATES[key] as MailTemplateDef;
    const support = internal ? null : await this.settings.support();
    if (!support) return letter;
    const foot = ['—', config.brandName, supportLine(support), support.email && !secretLink && 'Можно просто ответить на это письмо.'];
    return { ...letter, text: `${letter.text}\n\n${foot.filter(Boolean).join('\n')}`, ...(support.email ? { replyTo: support.email } : {}) };
  }

  /**
   * Письмо через очередь: запрос его не ждёт, а сбой почты до часа письмо переживает. Ошибок не бросает — письмо не
   * должно отменять уже сделанное. Записи в очереди не хранятся: в письмах бывают ссылки входа и личные данные.
   * false — письмо не ушло и само не уйдёт: ни очередь, ни почта его не приняли.
   */
  async later<K extends MailTemplateKey>(key: K, to: string, vars: MailVars<K>, opts: { headers?: Record<string, string> } = {}): Promise<boolean> {
    try {
      const mail: Mail = { to, ...(await this.signed(key, await this.render(key, vars))), headers: opts.headers };
      await this.jobs.enqueue('mail.send', mail, { attempts: MAIL_ATTEMPTS, backoffMs: MAIL_BACKOFF_MS, drop: true }).catch(async (e: Error) => {
        if (this.jobs.inline) throw e;
        this.logger.warn(`письмо ${key} мимо очереди: ${e.message}`);
        await this.deliver(mail);
      });
      return true;
    } catch (e) {
      this.logger.error(`письмо ${key} не отправлено: ${reasonOf(e)}`);
      return false;
    }
  }

  /** Отправить письмо сразу и узнать результат — для фоновых рассылок. headers — List-Unsubscribe у рассылок. */
  async send<K extends MailTemplateKey>(key: K, to: string, vars: MailVars<K>, opts: { headers?: Record<string, string> } = {}) {
    await this.mail.send({ to, ...(await this.signed(key, await this.render(key, vars))), headers: opts.headers });
  }

  // ─── админка ─────────────────────────────────────────────────────────

  private def(key: string) {
    if (!isKey(key)) throw new NotFoundException({ message: 'Шаблон не найден' });
    return { key, d: MAIL_TEMPLATES[key] as MailTemplateDef };
  }

  async list() {
    const o = await this.overrides();
    return Object.entries(MAIL_TEMPLATES as Record<string, MailTemplateDef>).map(([key, d]) => ({
      key, group: d.group, title: d.title, description: d.description, customized: o.has(key), updatedAt: o.get(key)?.updatedAt ?? null,
    }));
  }

  async view(key: string) {
    const { d } = this.def(key);
    const o = (await this.overrides()).get(key);
    return {
      key, group: d.group, title: d.title, description: d.description,
      vars: [...Object.entries(d.vars).map(([name, label]) => ({ name, label, required: d.required.includes(name) })), ...Object.entries(GLOBAL_VARS).map(([name, label]) => ({ name, label, required: false }))],
      subject: o?.subject ?? d.subject, text: o?.text ?? d.text,
      defaultSubject: d.subject, defaultText: d.text,
      customized: Boolean(o), updatedAt: o?.updatedAt ?? null, internal: Boolean(d.internal),
    };
  }

  private check(key: MailTemplateKey, input: MailTemplateSaveInput) {
    const errors = validateTemplate(key, input.subject, input.text);
    if (Object.keys(errors).length) throw new BadRequestException({ message: Object.values(errors)[0], errors });
  }

  async save(key: string, input: MailTemplateSaveInput, actor: User) {
    const { key: k, d } = this.def(key);
    this.check(k, input);
    const before = (await this.overrides()).get(k);
    // Совпадает с текстом по умолчанию — хранить нечего
    if (input.subject === d.subject && input.text === d.text) await this.prisma.mailTemplate.deleteMany({ where: { key: k } });
    else await this.prisma.mailTemplate.upsert({ where: { key: k }, update: { subject: input.subject, text: input.text, updatedById: actor.id }, create: { key: k, subject: input.subject, text: input.text, updatedById: actor.id } });
    this.invalidate();
    await this.audit.log(actor.id, 'mail_template.update', 'mail_template', k, {
      before: before ? { subject: before.subject, text: before.text } : 'default',
      after: { subject: input.subject, text: input.text },
    });
    return this.view(k);
  }

  async reset(key: string, actor: User) {
    const { key: k } = this.def(key);
    const r = await this.prisma.mailTemplate.deleteMany({ where: { key: k } });
    this.invalidate();
    if (r.count) await this.audit.log(actor.id, 'mail_template.reset', 'mail_template', k);
    return this.view(k);
  }

  /** Предпросмотр на тестовых данных: сохранённый текст или черновик из формы (с той же проверкой, что при сохранении) */
  async preview(key: string, draft?: MailTemplateSaveInput) {
    const { key: k, d } = this.def(key);
    if (draft) this.check(k, draft);
    const src = draft ?? (await this.view(k));
    return this.signed(k, this.fill(src, d.sample));
  }

  /** Тестовое письмо себе: тестовые данные, тема с пометкой [Тест] */
  async test(key: string, draft: MailTemplateSaveInput | undefined, actor: User) {
    const { key: k } = this.def(key);
    const p = await this.preview(k, draft);
    await this.mail.send({ ...p, to: actor.email, subject: `[Тест] ${p.subject}` });
    await this.audit.log(actor.id, 'mail_template.test', 'mail_template', k, { to: actor.email });
    this.logger.log(`Тестовое письмо ${k} → ${actor.email}`);
    return { ok: true, to: actor.email };
  }
}
