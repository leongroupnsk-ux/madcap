import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { SUPPORT_PHRASE, splitSupportText, supportContacts, supportEnv, supportLine, supportMailto, supportPhoneText, supportTel } from '@aesculap/shared';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertProductionConfig, config } from '../src/config';
import { MailService } from '../src/common/mail.service';
import { MAIL_TEMPLATES, type MailTemplateDef, type MailTemplateKey, type MailVars } from '../src/common/mail-templates';
import { MailTemplatesService } from '../src/common/mail-templates.service';
import { PrismaService } from '../src/common/prisma.service';
import { SettingsService } from '../src/common/settings.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { ShippingService } from '../src/orders/shipping.service';
import { ORIGIN, PASSWORD, agent, bootApp, mails, makeSupplier, makeUser, resetDb, tokenFrom, type Agent } from './helpers';
import { makeShop } from './shop';

const CONTACTS = { email: 'help@shop.test', phone: '+79991234567', hours: 'по будням с 10 до 19 мск' };
const FOOT = '—\nМедКапсула\nПоддержка: help@shop.test · +7 999 123-45-67 · по будням с 10 до 19 мск\nМожно просто ответить на это письмо.';
const REPO = path.resolve(__dirname, '../../..');

describe('контакты поддержки', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Agent;
  const env = { ...config.support };

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    owner = await makeUser(app, 'owner@example.ru', 'admin');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    config.support = { ...env };
  });

  const save = (body: object, a = owner) => a.put('/api/admin/system/settings/support').set('Origin', ORIGIN).send(body);
  const shown = async () => (await agent(app).get('/api/public-config').expect(200)).body.support;
  /** Окружение поменялось: значения прежнего ещё в кэше */
  const setEnv = (v: Partial<typeof env>) => {
    config.support = { ...env, ...v };
    app.get(SettingsService).invalidate();
  };

  describe('настройка', () => {
    it('владелец сохраняет, сайт видит сразу; запись в журнале — с прежними и новыми', async () => {
      expect(await shown()).toBeNull();
      const res = await save({ email: ' Help@Shop.test ', phone: '8 (999) 123-45-67', hours: CONTACTS.hours }).expect(200);
      expect(res.body).toEqual({ value: CONTACTS, defaults: { email: '', phone: '', hours: '' } });
      expect(await shown()).toEqual(CONTACTS);
      expect((await owner.get('/api/admin/system/settings/support').expect(200)).body.value).toEqual(CONTACTS);
      const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'settings.support' } });
      expect(log.data).toEqual({ before: { email: '', phone: '', hours: '' }, after: CONTACTS });
    });

    it('ошибки — по полям, ничего не сохраняется', async () => {
      for (const [body, field] of [
        [{ ...CONTACTS, email: 'help@' }, 'email'],
        [{ ...CONTACTS, phone: '12345' }, 'phone'],
        [{ ...CONTACTS, phone: 'спросить у Иры' }, 'phone'],
        [{ ...CONTACTS, hours: 'пн\nвт' }, 'hours'],
        [{ ...CONTACTS, hours: 'ч'.repeat(81) }, 'hours'],
      ] as const) {
        const res = await save(body);
        expect([res.status, Object.keys(res.body.errors)], JSON.stringify(body)).toEqual([400, [field]]);
      }
      expect(await prisma.platformSetting.count({ where: { key: 'support' } })).toBe(0);
    });

    it('меняет только владелец: сюда приходят ответы на письма', async () => {
      for (const staffRole of ['support', 'editor', 'moderator'] as const) {
        const a = await makeUser(app, `${staffRole}@example.ru`, 'admin');
        await prisma.user.update({ where: { email: `${staffRole}@example.ru` }, data: { staffRole } });
        expect((await a.get('/api/admin/system/settings/support')).status, staffRole).toBe(403);
        expect((await save(CONTACTS, a)).status, staffRole).toBe(403);
      }
      expect((await save(CONTACTS, await makeUser(app, 'buyer@example.ru'))).status).toBe(403);
      expect((await save(CONTACTS, agent(app))).status).toBe(401);
      expect(await shown()).toBeNull();
    });

    it('пустое поле — из окружения; отдельный адрес поддержки главнее почты оператора', async () => {
      expect(supportEnv({ OPERATOR_EMAIL: 'op@shop.test' }).email).toBe('op@shop.test');
      expect(supportEnv({ OPERATOR_EMAIL: 'op@shop.test', SUPPORT_EMAIL: ' env@shop.test ' }).email).toBe('env@shop.test');
      setEnv({ email: 'env@shop.test', hours: 'круглосуточно' });
      expect(await shown()).toEqual({ email: 'env@shop.test', phone: null, hours: 'круглосуточно' });
      await save({ email: '', phone: CONTACTS.phone, hours: '' }).expect(200);
      expect(await shown()).toEqual({ email: 'env@shop.test', phone: CONTACTS.phone, hours: 'круглосуточно' });
      await save({ email: 'help@shop.test', phone: '', hours: '' }).expect(200);
      expect(await shown()).toMatchObject({ email: 'help@shop.test', phone: null });
      // Часы без почты и телефона — не контакты
      expect(supportContacts({ hours: 'круглосуточно' })).toBeNull();
    });

    it('база не отвечает — сайт получает последние известные контакты или контакты из окружения', async () => {
      setEnv({ email: 'env@shop.test' });
      const down = () => vi.spyOn(prisma.platformSetting, 'findUnique').mockRejectedValue(new Error('база недоступна'));
      let broken = down();
      expect(await shown()).toEqual({ email: 'env@shop.test', phone: null, hours: null });
      broken.mockRestore();

      await save(CONTACTS).expect(200);
      expect(await shown()).toEqual(CONTACTS);
      broken = down();
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
      expect(await shown()).toEqual(CONTACTS);
      vi.useRealTimers();
      expect(broken).toHaveBeenCalled();
    });

    it('в продакшене без адреса поддержки API не стартует, демо-стенд — стартует', () => {
      const before = structuredClone(config);
      vi.stubEnv('UNSUBSCRIBE_SECRET', 'x'.repeat(32));
      vi.stubEnv('ALLOW_TEST_PROVIDERS', '');
      try {
        Object.assign(config, { isProd: true, mailDriver: 'smtp', smtpUrl: 'smtp://localhost', webOrigin: 'https://shop.test', storefrontRequirePayouts: true });
        config.payments = { ...config.payments, driver: 'yookassa', yookassaShopId: '1', yookassaSecret: 'x' };
        config.delivery = { ...config.delivery, driver: 'cdek', cdekClientId: 'x', cdekSecret: 'x' };
        expect(assertProductionConfig).toThrow(/^Небезопасная конфигурация продакшена:\n- нужен SUPPORT_EMAIL или OPERATOR_EMAIL.*\n\(/);
        vi.stubEnv('ALLOW_TEST_PROVIDERS', '1');
        expect(assertProductionConfig).not.toThrow();
        vi.stubEnv('ALLOW_TEST_PROVIDERS', '');
        config.support = supportEnv({ OPERATOR_EMAIL: 'op@shop.test' });
        expect(assertProductionConfig).not.toThrow();
      } finally {
        Object.assign(config, before);
        vi.unstubAllEnvs();
      }
    });
  });

  describe('письма', () => {
    const templates = (a: INestApplication) => a.get(MailTemplatesService);
    const keys = Object.keys(MAIL_TEMPLATES) as MailTemplateKey[];
    const internal = (k: MailTemplateKey) => Boolean((MAIL_TEMPLATES[k] as MailTemplateDef).internal);
    const sendAll = async () => {
      mails(app).length = 0;
      for (const k of keys) await templates(app).later(k, 'x@example.ru', MAIL_TEMPLATES[k].sample as MailVars<typeof k>);
      return Object.fromEntries(mails(app).map((m, i) => [keys[i], m]));
    };

    it('без контактов письма прежние: ни подписи, ни адреса для ответа', async () => {
      const sent = await sendAll();
      // В письме одноразовая ссылка входа — «просто ответить» не предлагаем: цитата переслала бы её
      for (const k of keys) expect(sent[k], k).toEqual({ to: 'x@example.ru', ...(await templates(app).render(k, MAIL_TEMPLATES[k].sample as MailVars<typeof k>)), headers: undefined });
    });

    it('каждое письмо покупателю и поставщику — с контактами, и на него можно ответить; письма своим — прежние', async () => {
      const plain = await sendAll();
      await save(CONTACTS).expect(200);
      const sent = await sendAll();
      expect(keys.filter(internal).sort()).toEqual(['auth.staff_invite', 'premium.lead_manager', 'premium.lead_message', 'staff.signal', 'system.alert']);
      // В письме одноразовая ссылка входа — «просто ответить» не предлагаем: цитата переслала бы её
      for (const k of keys) expect(sent[k], k).toEqual(internal(k) ? plain[k] : { ...plain[k], text: `${plain[k]!.text}\n\n${/\/(reset-password|supplier\/invite)\?token=/.test(plain[k]!.text) ? FOOT.slice(0, FOOT.lastIndexOf('\n')) : FOOT}`, replyTo: CONTACTS.email });
      // Просим ответить на письмо — значит, ответ дойдёт
      const asks = keys.filter((k) => /ответьте на (это |наше )?письмо/i.test(sent[k]!.text));
      expect(asks).toEqual(expect.arrayContaining(['order.delivery_failed', 'order.return_disputed', 'order.return_rejected']));
      expect(asks.filter((k) => !sent[k]!.replyTo)).toEqual([]);
    });

    it('переопределённый шаблон, предпросмотр и тестовое письмо — с той же подписью, что и у покупателя', async () => {
      await save(CONTACTS).expect(200);
      await makeUser(app, 'buyer@example.ru');
      const url = '/api/admin/system/mail-templates/privacy.photos_deleted';
      const body = { subject: 'Фото удалены', text: 'Мы удалили ваши фото.' };
      await owner.put(url).set('Origin', ORIGIN).send(body).expect(200);
      const expected = { subject: 'Фото удалены', text: `Мы удалили ваши фото.\n\n${FOOT}`, replyTo: CONTACTS.email };
      expect((await owner.post(`${url}/preview`).set('Origin', ORIGIN).send(body).expect(200)).body).toEqual(expected);
      await templates(app).send('privacy.photos_deleted', 'buyer@example.ru', {}, { headers: { 'List-Unsubscribe': '<https://shop.test/u>' } });
      expect(mails(app).at(-1)).toEqual({ ...expected, to: 'buyer@example.ru', headers: { 'List-Unsubscribe': '<https://shop.test/u>' } });
      await owner.post(`${url}/test`).set('Origin', ORIGIN).send(body).expect(200);
      expect(mails(app).at(-1)).toEqual({ ...expected, subject: '[Тест] Фото удалены', to: 'owner@example.ru' });
      // В редакторе подписи нет: её не сохранить в текст второй раз
      expect((await owner.get(url).expect(200)).body).toMatchObject({ text: body.text, internal: false });
      expect((await owner.get('/api/admin/system/mail-templates/system.alert').expect(200)).body.internal).toBe(true);
    });

    it('только телефон: подпись есть, а «ответьте на письмо» не обещаем', async () => {
      await save({ email: '', phone: CONTACTS.phone, hours: '' }).expect(200);
      await templates(app).later('privacy.photos_deleted', 'x@example.ru', {});
      const m = mails(app).at(-1)!;
      expect(m.text).toMatch(/\n\n—\nМедКапсула\nПоддержка: \+7 999 123-45-67$/);
      expect(m.replyTo).toBeUndefined();
    });

    it('почтовому серверу: Reply-To и пометка для автоответчиков, отписка из рассылки на месте', async () => {
      const received: string[] = [];
      const server = createServer((c) => {
        let data: string | null = null;
        let buf = '';
        c.write('220 test\r\n');
        c.on('data', (chunk) => {
          buf += chunk.toString();
          for (let i = buf.indexOf('\r\n'); i >= 0; i = buf.indexOf('\r\n')) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (data !== null) {
              if (line !== '.') data += `${line}\n`;
              else (received.push(data), (data = null), c.write('250 ok\r\n'));
            } else if (/^EHLO/i.test(line)) c.write('250 test\r\n');
            else if (/^DATA/i.test(line)) ((data = ''), c.write('354 go\r\n'));
            else if (/^QUIT/i.test(line)) c.end('221 bye\r\n');
            else c.write('250 ok\r\n');
          }
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const before = { mailDriver: config.mailDriver, smtpUrl: config.smtpUrl };
      Object.assign(config, { mailDriver: 'smtp', smtpUrl: `smtp://127.0.0.1:${(server.address() as AddressInfo).port}?ignoreTLS=true` });
      try {
        const mail = new MailService();
        const base = { to: 'x@example.ru', subject: 'Test', text: 'Hello' };
        await mail.send({ ...base, replyTo: 'help@shop.test', headers: { 'List-Unsubscribe': '<https://shop.test/u>' } });
        await mail.send(base);
      } finally {
        Object.assign(config, before);
        server.close();
      }
      expect(received).toHaveLength(2);
      expect(received[0]).toMatch(/^Reply-To: help@shop\.test$/m);
      expect(received[0]).toMatch(/^Auto-Submitted: auto-generated$/m);
      expect(received[0]).toMatch(/^List-Unsubscribe: <https:\/\/shop\.test\/u>$/m);
      expect(received[1]).not.toMatch(/Reply-To|Auto-Submitted/);
    });
  });

  it('Telegram поставщику: «напишите в поддержку» — с адресом, остальные сообщения прежние', async () => {
    const shop = await makeShop(app);
    await save(CONTACTS, shop.admin).expect(200);
    const member = await prisma.supplierMember.findFirstOrThrow({ where: { supplierId: shop.supA.supplierId } });
    await prisma.notificationSetting.create({ data: { userId: member.userId, supplierId: shop.supA.supplierId, telegramChatId: '77' } });
    const told: string[] = [];
    vi.spyOn(app.get(NotificationsService).telegram, 'later').mockImplementation(async (_, text) => void told.push(text));
    const o = await shop.paid();
    await shop.step(o.id, 'confirm');
    await prisma.shipment.update({ where: { id: o.id }, data: { shipBy: new Date(Date.now() - 1000) } });
    await app.get(ShippingService).sweep(new Date());
    expect(told).toHaveLength(2);
    expect(told[0]).toMatch(/^Новый заказ/);
    expect(told[0]).not.toContain('Поддержка:');
    expect(told[1]).toMatch(/напишите в поддержку, если отправить не получится\.\nПоддержка: help@shop\.test · .*\nhttp/);
  });

  describe('заблокированный пользователь', () => {
    const block = async (email: string, blocked = true) => prisma.user.update({ where: { email }, data: { blockedAt: blocked ? new Date() : null } });
    const post = (url: string, body: object) => agent(app).post(url).set('Origin', ORIGIN).send(body);
    const NEW = 'another-horse-2';
    const refused = (res: { status: number; body: object; headers: Record<string, unknown> }) => {
      expect([res.status, res.body]).toEqual([403, expect.objectContaining({ code: 'blocked', message: 'Аккаунт заблокирован. Напишите в поддержку.' })]);
      expect(res.headers['set-cookie']).toBeUndefined();
    };

    it('новый пароль по ссылке: отказ, ни сессии, ни нового пароля; после разблокировки та же ссылка работает', async () => {
      await makeUser(app, 'buyer@example.ru');
      await post('/api/auth/forgot-password', { email: 'buyer@example.ru' }).expect(204);
      const token = tokenFrom(mails(app).at(-1)!.text);
      const user = await block('buyer@example.ru');
      await prisma.session.deleteMany({ where: { userId: user.id } });

      const reset = () => post('/api/auth/reset-password', { token, password: NEW, passwordRepeat: NEW });
      refused(await reset());
      expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash).toBe(user.passwordHash);
      // Негодная ссылка о блокировке не говорит
      expect((await post('/api/auth/reset-password', { token: 'x'.repeat(43), password: NEW, passwordRepeat: NEW })).status).toBe(400);

      await block('buyer@example.ru', false);
      expect((await post('/api/auth/login', { email: 'buyer@example.ru', password: PASSWORD })).status).toBe(200);
      expect((await reset()).status).toBe(200);
      expect((await reset()).status).toBe(400);
      expect((await post('/api/auth/login', { email: 'buyer@example.ru', password: NEW })).status).toBe(200);
    });

    it('приглашение в кабинет поставщика: отказ, пароль прежний', async () => {
      const { supplierId } = await makeSupplier(app, owner, 'a@sup.ru', '7707083893');
      expect(supplierId).toBeTruthy();
      const token = tokenFrom(mails(app).filter((m) => m.text.includes('/supplier/invite')).at(-1)!.text);
      await prisma.authToken.updateMany({ where: { type: 'supplier_invite' }, data: { usedAt: null } });
      const user = await block('a@sup.ru');
      const sessions = await prisma.session.count();
      refused(await post('/api/auth/accept-invite', { token, password: NEW, passwordRepeat: NEW }));
      expect(await prisma.session.count()).toBe(sessions);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash).toBe(user.passwordHash);
    });
  });

  it('выгрузка данных называет, у кого просить файлы фото', async () => {
    await save(CONTACTS).expect(200);
    const buyer = await makeUser(app, 'buyer@example.ru');
    expect((await buyer.get('/api/me/export').expect(200)).body.support).toEqual(CONTACTS);
  });
});

describe('тексты о поддержке', () => {
  it('ссылкой становится только просьба обратиться', () => {
    const marked = (t: string) => splitSupportText(t).map((p) => (p.link ? `[${p.text}]` : p.text)).join('');
    expect(marked('Аккаунт заблокирован. Напишите в поддержку.')).toBe('Аккаунт заблокирован. Напишите в [поддержку].');
    expect(marked('Свяжитесь с поддержкой')).toBe('Свяжитесь с [поддержкой]');
    expect(marked('удаляется через владельца кабинета или поддержку')).toBe('удаляется через владельца кабинета или [поддержку]');
    expect(marked('Исправить — через поддержку. Или напишите в\u00a0поддержку!')).toBe('Исправить — через [поддержку]. Или напишите в\u00a0[поддержку]!');
    for (const t of ['повторите позже — поддержка уже знает', 'Отменено поддержкой: нет в наличии', 'Решение поддержки', 'передано из магазинов поддержкой', 'в поддержкухню', ''])
      expect(marked(t), t).toBe(t);
    // Разметка в тексте остаётся текстом: адрес берётся только из настроек
    expect(splitSupportText('<a href="https://evil.test">в поддержку</a>').filter((p) => p.link)).toEqual([{ text: 'поддержку', link: true }]);
  });

  it('адреса ссылок', () => {
    expect(supportMailto('help@shop.test', 'Заказ № 100123')).toBe('mailto:help@shop.test?subject=%D0%97%D0%B0%D0%BA%D0%B0%D0%B7%20%E2%84%96%20100123');
    expect(supportMailto('help@shop.test')).toBe('mailto:help@shop.test');
    expect([supportTel('8 (999) 123-45-67'), supportTel('+7 800 555-35-35')]).toEqual(['tel:+79991234567', 'tel:+78005553535']);
    expect([supportPhoneText('+79991234567'), supportPhoneText('88005553535'), supportPhoneText('+375 29 123')]).toEqual(['+7 999 123-45-67', '8 800 555-35-35', '+375 29 123']);
    expect(supportLine({ email: 'help@shop.test', phone: null, hours: null })).toBe('Поддержка: help@shop.test');
  });

  /** Все строки исходника: литералы, куски шаблонов и текст разметки; box — компонент, внутри которого текст стоит на экране */
  const strings = function* (file: string) {
    const src = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const walk = function* (node: ts.Node, box: string | null): Generator<{ text: string; box: string | null; at: string }> {
      const inner = ts.isJsxElement(node) ? node.openingElement.tagName.getText(src) : ts.isJsxFragment(node) ? null : box;
      if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node))
        yield { text: node.text.replace(/\s+/g, ' '), box, at: `${path.relative(REPO, file)}:${src.getLineAndCharacterOfPosition(node.getStart(src)).line + 1}` };
      const children: ts.Node[] = [];
      node.forEachChild((c) => void children.push(c));
      for (const c of children) yield* walk(c, inner);
    };
    yield* walk(src, null);
  };
  const sources = ['apps/api/src', 'apps/web/src', 'packages/shared/src'].flatMap((dir) =>
    readdirSync(path.join(REPO, dir), { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !f.endsWith('support/Support.tsx')).map((f) => path.join(REPO, dir, f)),
  );

  it('каждая просьба обратиться в поддержку написана так, что рядом с ней встанет адрес', () => {
    /** Просьба: глагол или «через» в одном предложении с поддержкой, и «нам» вместо неё */
    const ask = /(?:напишите|пишите|свяжитесь|обратитесь|обращайтесь|позвоните|сообщите|через|по запросу)\s[^.!?]*поддержк/i;
    const us = /(?:напишите|свяжитесь|обратитесь|позвоните)\s+(?:к\s+|с\s+)?нам/i;
    /** Компоненты, которые делают из просьбы ссылку. Строки вне разметки приходят на экран через Alert и ошибки полей */
    const LINKED = ['SupportText', 'SupportHint', 'Alert'];
    const bad: string[] = [];
    let found = 0;
    for (const file of sources)
      for (const { text, box, at } of strings(file)) {
        const phrase = SUPPORT_PHRASE.test(text);
        if (phrase) found++;
        if (us.test(text)) bad.push(`${at}: «${text}» — назовите поддержку`);
        for (const sentence of text.split(/(?<=[.!?])\s/)) if (ask.test(sentence) && !SUPPORT_PHRASE.test(sentence)) bad.push(`${at}: «${sentence}» — ссылка не встанет`);
        if (phrase && box && !LINKED.includes(box)) bad.push(`${at}: «${text}» внутри <${box}> — нужен SupportText`);
      }
    expect(bad).toEqual([]);
    expect(found).toBeGreaterThan(15);
  });

  it('проверка боевых настроек: адрес поддержки обязателен, на демо-стенде — предупреждение', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'check-env-'));
    const check = (env: string, ...args: string[]) => {
      const file = path.join(dir, 'env');
      writeFileSync(file, env);
      chmodSync(file, 0o600);
      let out = '';
      try {
        out = execFileSync('bash', [path.join(REPO, 'ops/check-env.sh'), file, ...args], { encoding: 'utf8', stdio: 'pipe' });
      } catch (e) {
        out = (e as { stdout: string }).stdout;
      }
      return out.split('\n').filter((l) => /^[✗!] (SUPPORT_EMAIL|OPERATOR_EMAIL — )/.test(l)).map((l) => l[0]);
    };
    try {
      expect(check('SUPPORT_EMAIL=help@shop.test')).toEqual([]);
      for (const v of ['', 'help', 'NoReply@shop.test', 'do-not-reply@shop.test', 'help@example.ru', 'Help <help@shop.test>']) {
        expect(check(`SUPPORT_EMAIL=${v}`), v).toEqual(['✗']);
        expect(check(`SUPPORT_EMAIL=${v}`, '--demo'), v).toEqual(['!']);
      }
      expect(check('OPERATOR_EMAIL=op@shop.test')).toEqual(['!']);
      expect(check('OPERATOR_EMAIL=op@example.ru')).toContain('✗');
      expect(check('SUPPORT_EMAIL=help@shop.test', '--demo')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
