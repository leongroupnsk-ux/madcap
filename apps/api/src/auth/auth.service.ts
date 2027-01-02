import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { AuthTokenType, Prisma, type User } from '@prisma/client';
import * as argon2 from 'argon2';
import type { Request } from 'express';
import { twofaRequired, twofaSetupRequired, type LoginInput, type NewPasswordInput, type RegisterInput } from '@aesculap/shared';
import { AuditService } from '../common/audit.service';
import { SettingsService } from '../common/settings.service';
import { LegalService } from '../common/legal.service';
import { PrismaService } from '../common/prisma.service';
import { MailTemplatesService } from '../common/mail-templates.service';
import { CaptchaService, captchaToken } from '../common/captcha.service';
import { RateLimitService, ipNet } from '../common/rate-limit.service';
import { newToken, sha256 } from '../common/crypto';
import { newTotpSecret, otpauthUrl, verifyTotp } from './totp';
import { config } from '../config';
import { accessOpen, closeLogins, forgetStranger } from './access';
import { knownBrowser } from './known-browser';
import { codeProblem } from './code-check';
import { dropCode } from './reset-2fa';
import { SessionService } from './session.service';

// Хэш-заглушка: проверка пароля идёт и для несуществующего email, чтобы время ответа не выдавало аккаунт.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= argon2.hash('timing-equalizer', { type: argon2.argon2id }));

/** Заблокированному — и при входе, и при новом пароле: без этого он получил бы сессию, которую сайт тут же не примет */
const accountBlocked = () => new ForbiddenException({ message: 'Аккаунт заблокирован. Напишите в поддержку.', code: 'blocked' });

const ipOf = (req: Request) => req.ip ?? 'unknown';
/** Чьи это попытки: браузера, из которого в аккаунт уже входили, или незнакомого — по адресу */
const attemptBy = (email: string, browser: string | null, ip: string) => `${email}:${browser ?? ipNet(ip)}`;

/** Счётчик попыток — аргументы RateLimitService.hit */
type Limit = readonly [action: string, subject: string, max: number, windowSec: number];

/** Письмо о входе с кодом: что изменилось и что делать, если это был кто-то другой */
export const TWOFA_NEWS = {
  on: {
    change: 'В вашем аккаунте включён вход с кодом: после пароля сайт спрашивает 6 цифр из приложения на телефоне. На других устройствах понадобится войти заново.',
    ifNotYou: 'сразу напишите в поддержку: кто-то знает ваш пароль и привязал вход к своему телефону.',
  },
  off: {
    change: 'В вашем аккаунте выключен вход с кодом: теперь для входа хватает пароля.',
    ifNotYou: 'задайте новый пароль по ссылке «Забыли пароль?» на странице входа. Если работаете в админке или кабинете поставщика, включите вход с кодом снова.',
  },
  reset: {
    change: 'Код входа в ваш аккаунт сброшен — так делают, когда потерян телефон. На всех устройствах понадобится войти заново: хватит пароля. Если работаете в админке или кабинете поставщика, включите там вход с кодом снова.',
    ifNotYou: 'задайте новый пароль по ссылке «Забыли пароль?» на странице входа и сразу напишите в поддержку.',
  },
};

export const publicUser = (u: User) => ({
  id: u.id,
  email: u.email,
  role: u.role,
  emailVerified: Boolean(u.emailVerifiedAt),
  accessOpen: accessOpen(u),
  phone: u.phone,
  staffRole: u.role === 'admin' ? (u.staffRole ?? 'owner') : null,
  totpEnabled: Boolean(u.totpEnabledAt),
});

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailTemplatesService,
    private readonly limits: RateLimitService,
    private readonly legal: LegalService,
    private readonly captcha: CaptchaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly sessions: SessionService,
  ) {}

  /** Сотруднику обязателен код входа — по разделам его роли или по выбору владельца («Безопасность») */
  async twofaRequired(user: User): Promise<boolean> {
    return user.role === 'admin' && twofaRequired(user, await this.settings.security());
  }

  /** …и он его ещё не включил: пока не включит, админка закрыта */
  async twofaSetupRequired(user: User): Promise<boolean> {
    return user.role === 'admin' && twofaSetupRequired({ role: user.role, staffRole: user.staffRole, totpEnabled: Boolean(user.totpEnabledAt) }, await this.settings.security());
  }

  async register(input: RegisterInput, req: Request): Promise<User> {
    const ip = ipOf(req);
    await this.limits.hit('register', ip, 10, 3600, this.captcha.gate(captchaToken(req), ip));
    const taken = () => new ConflictException({ message: 'Аккаунт с таким email уже есть', errors: { email: 'Аккаунт с таким email уже есть' } });
    if (await this.prisma.user.findUnique({ where: { email: input.email } })) throw taken();

    const user = await this.prisma.user.create({
      data: {
        email: input.email,
        passwordHash: await argon2.hash(input.password, { type: argon2.argon2id }),
        consents: {
          create: [
            { type: 'pdn', version: await this.legal.consentVersion('pdn'), ip },
            { type: 'offer', version: await this.legal.consentVersion('offer'), ip },
          ],
        },
      },
    }).catch((e: unknown) => {
      // Кнопку нажали дважды: второй запрос проверил почту раньше, чем первый создал аккаунт
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw taken();
      throw e;
    });
    await this.sendVerification(user);
    return user;
  }

  /**
   * Чужие попытки не закрывают вход владельцу. Браузер, из которого в аккаунт уже входили, считаем отдельно от всех; остальные —
   * по адресу, а все вместе — с бóльшим пределом, который знакомого браузера не касается. Считаем по почте из запроса, есть
   * такой аккаунт или нет: отказ об этом не говорит.
   */
  async login(input: LoginInput, req: Request): Promise<User> {
    const ip = ipOf(req);
    // Один «шлюз» на все счётчики: токен капчи одноразовый и проверяется один раз
    const captcha = this.captcha.gate(captchaToken(req), ip);
    await this.limits.hit('login-ip', ip, 20, 900, captcha);
    const user = await this.prisma.user.findUnique({ where: { email: input.email } });
    const browser = knownBrowser(req, user);
    const who = attemptBy(input.email, browser, ip);
    await this.limits.hit('login', who, 5, 900, captcha);
    if (!browser) await this.limits.hit('login-all', input.email, 30, 900, captcha);
    const ok = await argon2.verify(user?.passwordHash ?? (await getDummyHash()), input.password).catch(() => false);
    if (!user || !ok || user.deletedAt) throw new UnauthorizedException({ message: 'Неверный email или пароль' });
    // О блокировке говорим только после верного пароля — иначе это раскрывало бы наличие аккаунта.
    if (user.blockedAt) throw accountBlocked();
    await this.limits.reset('login', who);
    if (!browser) await this.limits.reset('login-all', input.email);
    // Пароль уже верный — дальше подбирали бы только код. Незнакомым браузерам — один счётчик на всех: адресов у подбирающего может быть много
    await this.checkCode(user, input.totp, 'Введите код из приложения', browser ? ['login-code', who, 5, 900] : ['login-code', user.id, 10, 3600]);
    return user;
  }

  /** Код входа, если он включён. Попытка считается до проверки: одновременные запросы не проверят больше кодов, чем разрешено */
  private async checkCode(user: User, code: string | undefined, ask: string, limit: Limit) {
    if (!user.totpEnabledAt || !user.totpSecret) return;
    // По totp_required форма показывает поле кода, введённое раньше остаётся
    if (!code) throw new UnauthorizedException({ message: ask, code: 'totp_required' });
    await this.limits.hit(...limit);
    const problem = await codeProblem(this.limits, user, code);
    if (problem) throw new UnauthorizedException({ message: problem, code: 'totp_required', errors: { totp: problem } });
    await this.limits.reset(limit[0], limit[1]);
  }

  async hasCapsule(userId: string): Promise<boolean> {
    return (await this.prisma.buyerProfile.count({ where: { userId, quizCompletedAt: { not: null } } })) > 0;
  }

  async sendVerification(user: User): Promise<void> {
    // Тому, кому открыт кабинет или админка, одного перехода по ссылке мало — см. verifyEmail
    if (user.role === 'admin' || (await this.prisma.supplierMember.count({ where: { userId: user.id } }))) return this.sendPasswordLink(user);
    const token = await this.issueToken(user.id, 'email_verify', config.tokens.emailVerifyHours * 60);
    await this.mail.later('auth.verify_email', user.email, { link: `${config.webOrigin}/verify-email?token=${token}`, hours: config.tokens.emailVerifyHours });
  }

  /** Свой счётчик, а не общий с «Забыли пароль?»: иначе чужая сессия заняла бы и попытки владельца почты */
  async resendVerification(user: User): Promise<void> {
    await this.limits.hit('resend', user.id, 3, 3600);
    await this.sendVerification(user);
  }

  async verifyEmail(token: string): Promise<void> {
    const record = await this.consumeToken(token, 'email_verify');
    // Доступ к кабинету или админке выдан по адресу почты, а пароль аккаунта мог задать не её владелец: такой аккаунт
    // подтверждает только новый пароль по ссылке из письма
    const { count } = await this.prisma.user.updateMany({
      where: { id: record.userId, OR: [{ emailVerifiedAt: { not: null } }, { role: { not: 'admin' }, supplierMembers: { none: {} } }] },
      data: { emailVerifiedAt: new Date() },
    });
    if (!count) throw new BadRequestException({ message: 'Для этого аккаунта почту подтверждает новый пароль. Запросите ссылку на странице «Забыли пароль?».' });
  }

  /**
   * Аккаунт, которому открывают кабинет или админку. Покупателю с этим адресом — только после нового пароля по ссылке из
   * приглашения: прежний мог задать не владелец почты. Кто уже работает на площадке, этот путь прошёл, а бывшему сотруднику он
   * нужен снова: рабочая почта могла перейти другому.
   */
  async accountForAccess(tx: Prisma.TransactionClient, email: string, role: 'supplier_staff' | 'admin'): Promise<User> {
    const user = await tx.user.findUnique({ where: { email }, include: { _count: { select: { supplierMembers: true } } } });
    // Пароль-заглушку никто не знает: вход только после установки пароля по приглашению
    if (!user) return tx.user.create({ data: { email, role, passwordHash: await argon2.hash(newToken(), { type: argon2.argon2id }) } });
    if (user.role === 'admin' || (user._count.supplierMembers && role !== 'admin')) return user;
    // Подтверждение почты не трогаем: приглашение могло быть ошибкой, и покупатель не должен из-за него выпасть из рассылки
    return tx.user.update({ where: { id: user.id }, data: { accessPendingAt: new Date() } });
  }

  private async sendPasswordLink(user: User): Promise<void> {
    const token = await this.issueToken(user.id, 'password_reset', config.tokens.passwordResetMinutes);
    await this.mail.later('auth.password_reset', user.email, { link: `${config.webOrigin}/reset-password?token=${token}`, minutes: config.tokens.passwordResetMinutes });
  }

  /**
   * Ответ одинаковый для существующего и несуществующего email (ТЗ §4.7). Общий предел — чтобы чужую почту не завалили
   * письмами. Владелец и за ним без ссылки не остаётся: ссылки из уже отправленных писем действуют (issueToken).
   */
  async forgotPassword(email: string, req: Request): Promise<void> {
    const ip = ipOf(req);
    const captcha = this.captcha.gate(captchaToken(req), ip);
    await this.limits.hit('forgot-ip', ip, 10, 3600, captcha);
    const user = await this.prisma.user.findUnique({ where: { email } });
    const browser = knownBrowser(req, user);
    await this.limits.hit('forgot', attemptBy(email, browser, ip), 3, 3600, captcha);
    await this.limits.hit(browser ? 'forgot-known' : 'forgot-all', email, 10, 3600, captcha);
    if (user && !user.deletedAt) await this.sendPasswordLink(user);
  }

  /** Новый пароль; все сессии пользователя закрываются. Возвращает пользователя для автовхода. */
  resetPassword(input: NewPasswordInput): Promise<User> {
    return this.setPassword(input, 'password_reset');
  }

  /**
   * Пароль по ссылке из письма; прежние сессии и остальные ссылки закрываются. Включён код входа — спрашиваем и его: почта
   * код не заменяет. Отказ (заблокирован, нет верного кода) откатывает транзакцию: прежними остаются и пароль, и ссылка.
   * Сначала всегда ссылка: без годной об аккаунте не узнать ничего.
   */
  private setPassword({ token, password, totp }: NewPasswordInput, type: AuthTokenType): Promise<User> {
    return this.prisma.$transaction(async (tx) => {
      // Строка аккаунта занята до конца: из двух ссылок, открытых одновременно, пароль задаст одна, и она погасит другую
      await tx.$queryRaw`SELECT u.id FROM users u JOIN auth_tokens t ON t."userId" = u.id WHERE t."tokenHash" = ${sha256(token)} FOR UPDATE OF u`;
      const { userId } = await this.consumeToken(token, type, tx);
      const before = await tx.user.findUniqueOrThrow({ where: { id: userId } });
      if (before.blockedAt) throw accountBlocked();
      const open = accessOpen(before);
      if (open) await this.checkCode(before, totp, 'Пароль ещё не сохранён: введите код из приложения', ['reset-code', userId, 5, 900]);
      const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
      if (!open) {
        // Ключи API кабинета — тоже вход: их создавал тот, кто пользовался аккаунтом раньше
        const keys = await tx.partnerApiKey.updateManyAndReturn({ where: { createdById: userId, revokedAt: null }, data: { revokedAt: new Date() } });
        for (const k of keys) await this.audit.record(tx, userId, 'partner_key.revoke', 'partner_api_key', k.id, { supplierId: k.supplierId });
      }
      return tx.user.update({ where: { id: userId }, data: { passwordHash, emailVerifiedAt: new Date(), accessPendingAt: null, ...(open ? closeLogins() : forgetStranger()) } });
    });
  }

  /** Приглашение сотрудника админки: ссылка на установку пароля (тот же механизм, что сброс), живёт 7 дней. */
  async sendStaffInvite(user: User, roleLabel: string): Promise<void> {
    const token = await this.issueToken(user.id, 'password_reset', 7 * 24 * 60);
    await this.mail.later('auth.staff_invite', user.email, { role: roleLabel, link: `${config.webOrigin}/reset-password?token=${token}` });
  }

  /**
   * Аккаунт для заказа из премиум-заявки — созданный менеджером или с неподтверждённой почтой: пароль никто не знает, покупатель
   * задаёт его по ссылке (механизм сброса пароля, 7 дней — как у приглашения сотрудника). Email подтверждается при установке пароля.
   */
  async sendAccountSetup(user: User, name: string, orderNumber: string): Promise<void> {
    const token = await this.issueToken(user.id, 'password_reset', 7 * 24 * 60);
    await this.mail.later('auth.account_created', user.email, { name, link: `${config.webOrigin}/reset-password?token=${token}`, 'order.number': orderNumber });
  }

  /** Письмо-приглашение сотруднику поставщика: ссылка на установку пароля, живёт 7 дней. */
  async sendSupplierInvite(user: User, supplierName: string): Promise<void> {
    const token = await this.issueToken(user.id, 'supplier_invite', 7 * 24 * 60);
    await this.mail.later('supplier.invite', user.email, { 'supplier.name': supplierName, link: `${config.webOrigin}/supplier/invite?token=${token}` });
  }

  acceptInvite(input: NewPasswordInput): Promise<User> {
    return this.setPassword(input, 'supplier_invite');
  }

  /**
   * Шаг 1 включения кода: ключ сохраняется, но не действует, пока его не подтвердит код. Пароль спрашиваем, потому что этот шаг
   * привязывает вход к телефону: открытой на чужом компьютере страницы для этого мало.
   */
  async totpSetup(user: User, password: string) {
    await this.limits.hit('totp-setup', user.id, 5, 900);
    if (!(await argon2.verify(user.passwordHash, password).catch(() => false))) throw new BadRequestException({ message: 'Неверный пароль', errors: { password: 'Неверный пароль' } });
    await this.limits.reset('totp-setup', user.id);
    const secret = newTotpSecret();
    // Условие — на случай второй вкладки: ключ, по которому уже входят, не заменяем
    const { count } = await this.prisma.user.updateMany({ where: { id: user.id, totpEnabledAt: null }, data: { totpSecret: secret } });
    if (!count) throw new BadRequestException({ message: 'Вход с кодом уже включён. Обновите страницу.' });
    return { secret, otpauthUrl: otpauthUrl(config.brandName, user.email, secret) };
  }

  /**
   * Шаг 2: код подошёл — с этой минуты без него не войти. Остальные входы закрываем: они открыты по одному паролю, а разделы,
   * куда пускают только с кодом, открылись бы и им. Этот код ещё пригодится: сразу после включения его вводят, меняя реквизиты.
   */
  async totpEnable(user: User, code: string, req: Request) {
    await this.limits.hit('totp', user.id, 5, 900);
    if (!user.totpSecret || !verifyTotp(user.totpSecret, code)) {
      throw new BadRequestException({ message: 'Неверный код', errors: { code: 'Неверный код' } });
    }
    await this.limits.reset('totp', user.id);
    // Включаем именно тот ключ, по которому проверили код: в другой вкладке его могли заменить, и войти стало бы нельзя
    const { totpSecret } = user;
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({ where: { id: user.id, totpSecret, totpEnabledAt: null }, data: { totpEnabledAt: new Date() } });
      if (!count) throw new ConflictException({ message: 'Вход с кодом уже включён, или ключ поменялся в другой вкладке. Обновите страницу.' });
      await this.sessions.destroyOthers(tx, user.id, req);
    });
    if (user.role === 'admin') await this.audit.log(user.id, 'auth.2fa.enable', 'user', user.id);
    await this.tellTwofa(user.email, 'on');
    return this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
  }

  async totpDisable(user: User, code: string) {
    // Обязательный код выключить нельзя — иначе админка сразу закроется до повторной настройки
    if (await this.twofaRequired(user)) throw new BadRequestException({ message: 'Для вашей роли код входа обязателен — выключить его нельзя', code: 'twofa_required_by_policy' });
    await this.limits.hit('totp', user.id, 5, 900);
    const problem = user.totpEnabledAt ? await codeProblem(this.limits, user, code) : 'Неверный код';
    if (problem) throw new BadRequestException({ message: problem, errors: { code: problem } });
    await this.limits.reset('totp', user.id);
    const { count } = await this.prisma.user.updateMany({ where: { id: user.id, totpSecret: user.totpSecret }, data: { totpEnabledAt: null, totpSecret: null } });
    if (!count) throw new ConflictException({ message: 'Вход с кодом уже выключен. Обновите страницу.' });
    if (user.role === 'admin') await this.audit.log(user.id, 'auth.2fa.disable', 'user', user.id);
    await this.tellTwofa(user.email, 'off');
    return this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
  }

  /**
   * Владелец площадки сбрасывает код тому, кто потерял телефон. Себе — нельзя: код снимал бы любой, кто сел за открытую админку.
   * supplierId — сотрудник поставщика: запись попадёт в историю его карточки.
   */
  async resetTwofa(userId: string, admin: User, supplierId?: string) {
    if (userId === admin.id) throw new BadRequestException({ message: 'Себе код входа не сбросить: попросите другого владельца площадки, а если его нет — администратора сервера.' });
    const user = await this.prisma.user.findFirst({ where: { id: userId, deletedAt: null } });
    if (!user) throw new NotFoundException({ message: 'Пользователь не найден' });
    if (!user.totpEnabledAt) throw new ConflictException({ message: 'Вход с кодом у этого человека уже выключен. Обновите страницу.' });
    await dropCode(this.prisma, user, { actorId: admin.id, ...(supplierId ? { entity: 'supplier', entityId: supplierId } : { entity: 'user', entityId: userId }), data: { email: user.email } });
    await this.tellTwofa(user.email, 'reset');
  }

  private async tellTwofa(email: string, what: keyof typeof TWOFA_NEWS) {
    await this.mail.later('auth.twofa_changed', email, TWOFA_NEWS[what]);
  }

  /**
   * Прежние ссылки новая не отменяет: письмо, пришедшее минуту назад, могли уже открыть, а новое — запросить посторонний.
   * Сколько их живёт сразу, ограничивают лимиты запросов и срок ссылки; новый пароль гасит все (closeLogins).
   */
  private async issueToken(userId: string, type: AuthTokenType, ttlMinutes: number): Promise<string> {
    const token = newToken();
    await this.prisma.authToken.create({
      data: { userId, type, tokenHash: sha256(token), expiresAt: new Date(Date.now() + ttlMinutes * 60_000) },
    });
    return token;
  }

  /** Атомарно: из двух одновременных запросов с одной ссылкой проходит только один. */
  private async consumeToken(token: string, type: AuthTokenType, tx: Prisma.TransactionClient = this.prisma) {
    const tokenHash = sha256(token);
    const now = new Date();
    const used = await tx.authToken.updateMany({ where: { tokenHash, type, usedAt: null, expiresAt: { gt: now } }, data: { usedAt: now } });
    if (used.count === 0) throw new BadRequestException({ message: 'Ссылка недействительна или устарела. Запросите новую.' });
    return tx.authToken.findUniqueOrThrow({ where: { tokenHash } });
  }
}
