import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import type { Request, Response } from 'express';
import { MONEY_ROLES, STAFF_AREAS, STAFF_ROLES, canAccess, type StaffArea, type StaffRoleId } from '@aesculap/shared';
import * as argon2 from 'argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/auth.service';
import { SessionService } from '../src/auth/session.service';
import { resetTwoFactor } from '../src/auth/reset-2fa';
import { newTotpSecret, totpCode } from '../src/auth/totp';
import { PrismaService } from '../src/common/prisma.service';
import { SettingsService } from '../src/common/settings.service';
import { config } from '../src/config';
import { ORIGIN, PASSWORD, agent, bootApp, enableCode, mails, makeSupplier, makeUser, resetDb, type Agent } from './helpers';

/** Роли с денежными разделами — словами, а не из кода: новая денежная роль должна быть решением, а не случайностью */
const MONEY: StaffRoleId[] = ['owner', 'moderator', 'editor', 'support'];

describe('код входа сотрудников: кому обязателен, включение, сброс', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
  });

  /** Сотрудник с ролью; по умолчанию код ещё не включён */
  async function hire(staffRole: StaffRoleId, opts = { twofa: false }) {
    const a = await makeUser(app, `${staffRole}@example.ru`, 'admin', opts);
    await prisma.user.update({ where: { email: `${staffRole}@example.ru` }, data: { staffRole } });
    return a;
  }
  const saveSetting = async (require2faRoles: string[]) => {
    await prisma.platformSetting.upsert({ where: { key: 'security' }, update: { value: { require2faRoles } }, create: { key: 'security', value: { require2faRoles } } });
    app.get(SettingsService).invalidate();
  };
  const letters = (to: string) => mails(app).filter((m) => m.to === to && m.subject.startsWith('Изменился вход в аккаунт'));
  const signIn = (email: string, totp?: string) => agent(app).post('/api/auth/login').set('Origin', ORIGIN).send({ email, password: PASSWORD, totp });

  it('владелец без кода получает twofa_setup_required, включает код — и доступ открывается', async () => {
    const login = agent(app);
    await prisma.user.create({ data: { email: 'owner@example.ru', role: 'admin', emailVerifiedAt: new Date(), passwordHash: await argon2.hash(PASSWORD) } });
    const res = await login.post('/api/auth/login').set('Origin', ORIGIN).send({ email: 'owner@example.ru', password: PASSWORD }).expect(200);
    // Клиент по этому флагу сразу ведёт на страницу включения 2FA
    expect(res.body.user.twofaSetupRequired).toBe(true);

    const blocked = await login.get('/api/admin/orders');
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('twofa_setup_required');
    expect((await login.get('/api/admin/system/staff')).body.code).toBe('twofa_setup_required');
    // /me и включение кода доступны
    expect((await login.get('/api/auth/me').expect(200)).body.user).toMatchObject({ staffRole: 'owner', totpEnabled: false, twofaSetupRequired: true });

    const { user, secret } = await enableCode(login);
    expect(user).toMatchObject({ totpEnabled: true, twofaSetupRequired: false });
    expect((await login.get('/api/admin/orders')).status).toBe(200);
    expect((await login.get('/api/auth/me')).body.user).toMatchObject({ twofaRequired: true, twofaSetupRequired: false });

    // Выключить обязательный код нельзя — иначе админка снова закроется
    const off = await login.post('/api/auth/totp/disable').set('Origin', ORIGIN).send({ code: totpCode(secret) });
    expect(off.status).toBe(400);
    expect(off.body.code).toBe('twofa_required_by_policy');

    const log = (await login.get('/api/admin/system/audit?action=auth.2fa')).body;
    expect(log.map((r: { action: string }) => r.action)).toEqual(['auth.2fa.enable']);

    // Выход работает и без кода (проверен отдельно на пользователе, которому он обязателен)
    const other = await makeUser(app, 'owner2@example.ru', 'admin', { twofa: false });
    await other.post('/api/auth/logout').set('Origin', ORIGIN).expect(204);
    expect((await other.get('/api/auth/me')).status).toBe(401);
  });

  it('обязателен всем ролям с денежным разделом, и список берётся из таблицы разделов', async () => {
    expect(MONEY_ROLES).toEqual(MONEY);
    for (const role of Object.keys(STAFF_ROLES) as StaffRoleId[]) {
      expect(MONEY_ROLES.includes(role), role).toBe((Object.keys(STAFF_AREAS) as StaffArea[]).some((a) => STAFF_AREAS[a].money && canAccess(role, a)));
    }
    const page = { owner: 'system/staff', moderator: 'moderation', editor: 'dictionaries', support: 'orders', stylist: 'stylist' } as const;
    for (const role of Object.keys(page) as StaffRoleId[]) {
      const a = await hire(role);
      const res = await a.get(`/api/admin/${page[role]}`);
      const required = MONEY.includes(role);
      expect([res.status, res.body.code], role).toEqual(required ? [403, 'twofa_setup_required'] : [200, undefined]);
      expect((await a.get('/api/auth/me')).body.user, role).toMatchObject({ twofaRequired: required, twofaSetupRequired: required });
      const { secret } = await enableCode(a);
      expect((await a.get(`/api/admin/${page[role]}`)).status, role).toBe(200);
      const off = await a.post('/api/auth/totp/disable').set('Origin', ORIGIN).send({ code: totpCode(secret) });
      expect([off.status, off.body.code], role).toEqual(required ? [400, 'twofa_required_by_policy'] : [200, undefined]);
    }
  });

  it('настройка, сохранённая раньше, денежные роли не освобождает; остальным код включает владелец', async () => {
    const owner = await makeUser(app, 'boss@example.ru', 'admin');
    const support = await hire('support');
    const stylist = await hire('stylist');
    for (const saved of [['owner'], ['owner', 'stylist'], ['нет такой роли']]) {
      await saveSetting(saved);
      expect((await support.get('/api/admin/orders')).body.code, saved.join()).toBe('twofa_setup_required');
      expect((await owner.get('/api/admin/system/settings/security').expect(200)).body).toEqual({ require2faRoles: saved.includes('stylist') ? [...MONEY, 'stylist'] : MONEY });
    }
    await prisma.platformSetting.deleteMany();
    app.get(SettingsService).invalidate();
    expect((await stylist.get('/api/admin/stylist')).status).toBe(200);

    const save = (require2faRoles: string[]) => owner.put('/api/admin/system/settings/security').set('Origin', ORIGIN).send({ require2faRoles });
    for (const gone of MONEY) {
      const res = await save(MONEY.filter((r) => r !== gone));
      expect([res.status, res.body.errors?.require2faRoles], gone).toEqual([400, 'Код входа обязателен всем, кто работает с деньгами: владелец, модератор, редактор, поддержка']);
    }
    await save([...MONEY, 'stylist', 'stylist']).expect(200);
    expect((await owner.get('/api/admin/system/settings/security')).body).toEqual({ require2faRoles: [...MONEY, 'stylist'] });
    expect((await stylist.get('/api/admin/stylist')).body.code).toBe('twofa_setup_required');
    await enableCode(stylist);
    expect((await stylist.get('/api/admin/stylist')).status).toBe(200);

    const log = (await owner.get('/api/admin/system/audit?action=settings.security')).body;
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actor: 'boss@example.ru', data: { before: { require2faRoles: MONEY }, after: { require2faRoles: [...MONEY, 'stylist'] } } });
  });

  it('пустой список из демо-данных снимает обязательный код только на машине разработки', async () => {
    const support = await hire('support');
    await saveSetting([]);
    expect((await support.get('/api/admin/orders')).status).toBe(200);
    const { isProd } = config;
    try {
      config.isProd = true;
      app.get(SettingsService).invalidate();
      expect((await support.get('/api/admin/orders')).body.code).toBe('twofa_setup_required');
    } finally {
      config.isProd = isProd;
    }
  });

  it('покупателя и поставщика правило не касается', async () => {
    const buyer = await makeUser(app, 'buyer@example.ru');
    expect((await buyer.get('/api/auth/me')).body.user).toMatchObject({ twofaRequired: false, twofaSetupRequired: false });
    expect((await buyer.get('/api/admin/orders')).status).toBe(403);
    expect((await buyer.get('/api/admin/orders')).body.code).toBeUndefined();
  });

  it('включение спрашивает пароль: неверный — ошибка у поля, после пяти попыток нужно подождать, верный обнуляет счёт', async () => {
    const a = await makeUser(app, 'owner@example.ru', 'admin', { twofa: false });
    const setup = (password?: string) => a.post('/api/auth/totp/setup').set('Origin', ORIGIN).send({ password });
    const key = async () => (await prisma.user.findUniqueOrThrow({ where: { email: 'owner@example.ru' } })).totpSecret;
    expect((await setup()).body.errors).toHaveProperty('password');
    expect((await setup('')).body.errors).toEqual({ password: 'Введите пароль' });
    for (let i = 0; i < 4; i++) expect([(await setup('ne-tot-parol')).status, (await setup('').then((r) => r.status))]).toEqual([400, 400]);
    await setup(PASSWORD).expect(201);
    const first = await key();
    for (let i = 0; i < 5; i++) {
      const res = await setup('ne-tot-parol');
      expect([res.status, res.body.errors]).toEqual([400, { password: 'Неверный пароль' }]);
    }
    const late = await setup(PASSWORD);
    expect([late.status, late.body.message]).toEqual([429, expect.stringMatching(/^Слишком много попыток. Повторите через \d+ мин\.$/)]);
    expect(await key()).toBe(first);
    // У другого человека свой счёт
    const other = await makeUser(app, 'second@example.ru', 'admin', { twofa: false });
    await other.post('/api/auth/totp/setup').set('Origin', ORIGIN).send({ password: PASSWORD }).expect(201);
  });

  it('две вкладки: работающий ключ не подменяется, а включается только тот, по которому проверили код', async () => {
    const auth = app.get(AuthService);
    const a = await makeUser(app, 'owner@example.ru', 'admin', { twofa: false });
    const load = () => prisma.user.findUniqueOrThrow({ where: { email: 'owner@example.ru' } });
    const before = await load();
    const { secret: old } = (await a.post('/api/auth/totp/setup').set('Origin', ORIGIN).send({ password: PASSWORD }).expect(201)).body;
    const stale = await load();
    // В другой вкладке взяли новый ключ: код от старого уже ничего не включит
    await a.post('/api/auth/totp/setup').set('Origin', ORIGIN).send({ password: PASSWORD }).expect(201);
    await expect(auth.totpEnable(stale, totpCode(old), {} as Request)).rejects.toMatchObject({ status: 409 });
    expect((await load()).totpEnabledAt).toBeNull();
    const { secret } = await enableCode(a);
    // Запрос ключа, который начался раньше включения, работающий ключ не трогает
    await expect(auth.totpSetup(before, PASSWORD)).rejects.toMatchObject({ status: 400 });
    expect((await load()).totpSecret).toBe(secret);
    await signIn('owner@example.ru', totpCode(secret)).expect(200);
  });

  it('включили код — остальные входы закрыты: они открыты по одному паролю; браузер, где включали, работает дальше', async () => {
    const { agent: sup } = await makeSupplier(app, await makeUser(app, 'owner@example.ru', 'admin'), 'owner@sup.ru', '7707083893');
    const other = agent(app);
    await other.post('/api/auth/login').set('Origin', ORIGIN).send({ email: 'owner@sup.ru', password: PASSWORD }).expect(200);
    const buyer = await makeUser(app, 'buyer@example.ru');
    // Вход, который проверил пароль раньше, чем включили код, закончится уже после
    const stale = await prisma.user.findUniqueOrThrow({ where: { email: 'owner@sup.ru' } });
    await enableCode(sup);
    await sup.get('/api/supplier/me').expect(200);
    expect((await other.get('/api/supplier/me')).status).toBe(401);
    await buyer.get('/api/auth/me').expect(200);
    await expect(app.get(SessionService).create(stale, {} as Request, {} as Response)).rejects.toMatchObject({ status: 401 });
    expect(await prisma.session.count({ where: { userId: stale.id } })).toBe(1);
  });

  it('обновление закрывает входы, открытые раньше, чем включили код', async () => {
    const [early, late] = [await makeUser(app, 'a@example.ru', 'admin'), await makeUser(app, 'b@example.ru', 'admin')];
    const buyer = await makeUser(app, 'buyer@example.ru');
    await prisma.user.update({ where: { email: 'a@example.ru' }, data: { totpEnabledAt: new Date(Date.now() + 1000) } });
    await prisma.$executeRawUnsafe(readFileSync(resolve(__dirname, '../prisma/migrations/20270104110000_logins_before_code/migration.sql'), 'utf8'));
    expect([(await early.get('/api/auth/me')).status, (await late.get('/api/auth/me')).status, (await buyer.get('/api/auth/me')).status]).toEqual([401, 200, 200]);
  });

  it('попытки считаем только неверные: включать и выключать код можно сколько нужно', async () => {
    const { agent: sup } = await makeSupplier(app, await makeUser(app, 'owner@example.ru', 'admin'), 'owner@sup.ru', '7707083893');
    const off = (code: string) => sup.post('/api/auth/totp/disable').set('Origin', ORIGIN).send({ code });
    for (let i = 0; i < 4; i++) await off(totpCode((await enableCode(sup)).secret)).expect(200);
    const { secret } = await enableCode(sup);
    for (let i = 0; i < 5; i++) await off('000000').expect(400);
    await off(totpCode(secret)).expect(429);
  });

  it('о включении и выключении — письмо на почту аккаунта', async () => {
    const { agent: sup } = await makeSupplier(app, await makeUser(app, 'owner@example.ru', 'admin'), 'owner@sup.ru', '7707083893');
    const { secret } = await enableCode(sup);
    expect(letters('owner@sup.ru').map((m) => m.text)).toEqual([expect.stringMatching(/включён вход с кодом[\s\S]*Если это были не вы — сразу напишите в поддержку/)]);
    expect((await sup.post('/api/auth/totp/disable').set('Origin', ORIGIN).send({ code: '000000' })).status).toBe(400);
    expect(letters('owner@sup.ru')).toHaveLength(1);
    await sup.post('/api/auth/totp/disable').set('Origin', ORIGIN).send({ code: totpCode(secret) }).expect(200);
    expect(letters('owner@sup.ru').at(-1)!.text).toMatch(/выключен вход с кодом[\s\S]*Если это были не вы — задайте новый пароль/);
    expect(letters('owner@sup.ru')).toHaveLength(2);
    // Ни ключа, ни кода в письмах нет
    expect(JSON.stringify(letters('owner@sup.ru'))).not.toContain(secret);
  });

  describe('телефон потерян: код сбрасывает владелец площадки', () => {
    const idOf = async (email: string) => (await prisma.user.findUniqueOrThrow({ where: { email } })).id;
    const resetStaff = (a: Agent, id: string) => a.post(`/api/admin/users/${id}/reset-code`).set('Origin', ORIGIN).send({});

    it('сотруднику: код выключен, сессии закрыты, запись в журнале, письмо; дальше — пароль и новая настройка', async () => {
      const owner = await makeUser(app, 'boss@example.ru', 'admin');
      const support = await hire('support', { twofa: true });
      await support.get('/api/admin/orders').expect(200);
      const id = await idOf('support@example.ru');
      const list = async () => Object.fromEntries(((await owner.get('/api/admin/system/staff').expect(200)).body as { email: string; twoFactor: boolean; canResetCode: boolean }[]).map((u) => [u.email, [u.twoFactor, u.canResetCode]]));
      expect(await list()).toEqual({ 'boss@example.ru': [true, false], 'support@example.ru': [true, true] });

      await resetStaff(owner, id).expect(200);
      expect(await list()).toEqual({ 'boss@example.ru': [true, false], 'support@example.ru': [false, false] });
      expect(await prisma.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ totpEnabledAt: null, totpSecret: null });
      expect((await support.get('/api/auth/me')).status).toBe(401);
      expect(await prisma.auditLog.findMany({ where: { action: 'auth.2fa.reset' } })).toMatchObject([{ actorId: await idOf('boss@example.ru'), entity: 'user', entityId: id, data: { email: 'support@example.ru' } }]);
      expect(letters('support@example.ru').map((m) => m.text)).toEqual([expect.stringMatching(/Код входа в ваш аккаунт сброшен[\s\S]*Если это были не вы — задайте новый пароль[\s\S]*напишите в поддержку/)]);

      const again = agent(app);
      expect((await again.post('/api/auth/login').set('Origin', ORIGIN).send({ email: 'support@example.ru', password: PASSWORD }).expect(200)).body.user.twofaSetupRequired).toBe(true);
      expect((await again.get('/api/admin/orders')).body.code).toBe('twofa_setup_required');
      await enableCode(again);
      await again.get('/api/admin/orders').expect(200);
    });

    it('бывшему сотруднику — в «Пользователях»: код остаётся и без работы, а снять его может только владелец площадки', async () => {
      const owner = await makeUser(app, 'boss@example.ru', 'admin');
      const support = await hire('support', { twofa: true });
      await makeUser(app, 'byvshij@example.ru', 'buyer', { twofa: true });
      const row = async (a: Agent) => ((await a.get('/api/admin/users?q=byvshij').expect(200)).body as { id: string; can: { resetCode: boolean } }[])[0]!;
      const { id, can } = await row(owner);
      expect([can.resetCode, (await row(support)).can.resetCode]).toEqual([true, false]);
      expect((await resetStaff(support, id)).status).toBe(403);
      await resetStaff(owner, id).expect(200);
      expect((await row(owner)).can.resetCode).toBe(false);
      expect(letters('byvshij@example.ru')).toHaveLength(1);
      await signIn('byvshij@example.ru').expect(200);
    });

    it('не себе, не тому, у кого код выключен, и не тому, кого нет', async () => {
      const owner = await makeUser(app, 'boss@example.ru', 'admin');
      await hire('support');
      const self = await resetStaff(owner, await idOf('boss@example.ru'));
      expect([self.status, self.body.message]).toEqual([400, expect.stringMatching(/^Себе код входа не сбросить: попросите другого владельца/)]);
      expect((await resetStaff(owner, await idOf('support@example.ru'))).status).toBe(409);
      expect((await resetStaff(owner, randomUUID())).status).toBe(404);
      await owner.get('/api/admin/orders').expect(200);
      expect(await prisma.auditLog.count({ where: { action: 'auth.2fa.reset' } })).toBe(0);
      expect(letters('boss@example.ru')).toEqual([]);
    });

    it('двое владельцев нажали разом: сброс, запись и письмо — одни', async () => {
      const [one, two] = [await makeUser(app, 'boss@example.ru', 'admin'), await makeUser(app, 'boss2@example.ru', 'admin')];
      await hire('support', { twofa: true });
      const id = await idOf('support@example.ru');
      const res = await Promise.all([resetStaff(one, id), resetStaff(two, id)]);
      expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await prisma.auditLog.count({ where: { action: 'auth.2fa.reset' } })).toBe(1);
      expect(letters('support@example.ru')).toHaveLength(1);
    });

    it('сброс, включение и удаление в тот же миг, когда человек работает: никто не получает ошибку базы', async () => {
      const owner = await makeUser(app, 'boss@example.ru', 'admin');
      for (const way of ['сброс', 'удаление', 'включение'] as const) {
        for (let i = 0; i < 5; i++) {
          const email = `p${i}-${randomUUID()}@example.ru`;
          const person = await makeUser(app, email, 'buyer', { twofa: way === 'сброс' });
          const id = await idOf(email);
          const key = way === 'включение' ? (await person.post('/api/auth/totp/setup').set('Origin', ORIGIN).send({ password: PASSWORD }).expect(201)).body.secret : null;
          // Отметка «был на сайте» пишется не чаще раза в 10 минут — здесь она нужна каждому запросу
          await prisma.session.updateMany({ where: { userId: id }, data: { lastSeenAt: new Date(0) } });
          const act = key
            ? person.post('/api/auth/totp/enable').set('Origin', ORIGIN).send({ code: totpCode(key) })
            : way === 'сброс' ? resetStaff(owner, id) : owner.post(`/api/admin/users/${id}/delete`).set('Origin', ORIGIN).send({});
          const me = () => person.get('/api/auth/me');
          const res = await Promise.all([me(), act, me(), me()]);
          expect(res[1].status, way).toBe(200);
          // 401 — вход уже закрыт
          expect(res.map((r) => r.status).filter((st) => st !== 200 && st !== 401), way).toEqual([]);
        }
      }
    });

    it('сотруднику поставщика — из карточки поставщика, и это видно в её истории', async () => {
      const owner = await makeUser(app, 'boss@example.ru', 'admin');
      const a = await makeSupplier(app, owner, 'a@sup.ru', '7707083893');
      const b = await makeSupplier(app, owner, 'b@sup.ru', '7736050003');
      await enableCode(a.agent);
      const id = await idOf('a@sup.ru');
      const reset = (supplierId: string, who = owner) => who.post(`/api/admin/suppliers/${supplierId}/members/${id}/reset-code`).set('Origin', ORIGIN).send({});
      const card = async (who = owner) => (await who.get(`/api/admin/suppliers/${a.supplierId}`).expect(200)).body;
      expect((await card()).members).toMatchObject([{ email: 'a@sup.ru', twoFactor: true, canResetCode: true }]);
      const support = await hire('support', { twofa: true });
      expect((await card(support)).members[0].canResetCode).toBe(false);
      expect((await reset(a.supplierId, support)).status).toBe(403);
      expect((await reset(b.supplierId)).status).toBe(404);

      const fresh = (await reset(a.supplierId).expect(200)).body;
      expect(fresh.members).toMatchObject([{ twoFactor: false, canResetCode: false }]);
      expect(fresh.history[0]).toMatchObject({ title: 'Сброшен код входа сотрудника', text: 'a@sup.ru', actor: 'boss@example.ru' });
      expect((await a.agent.get('/api/supplier/me')).status).toBe(401);
      expect(letters('a@sup.ru')).toHaveLength(2);
      await signIn('a@sup.ru').expect(200);
      // Владелец площадки, который сам числится у поставщика, через карточку себе код не сбросит
      await prisma.supplierMember.create({ data: { supplierId: a.supplierId, userId: await idOf('boss@example.ru'), role: 'catalog' } });
      const me = (await card()).members.find((m: { email: string }) => m.email === 'boss@example.ru');
      expect(me.canResetCode).toBe(false);
      expect((await owner.post(`/api/admin/suppliers/${a.supplierId}/members/${me.userId}/reset-code`).set('Origin', ORIGIN).send({})).status).toBe(400);
    });
  });

  it('аварийный сброс с сервера: выключает код, закрывает сессии, пишет в журнал', async () => {
    const owner = await makeUser(app, 'owner@example.ru', 'admin');
    expect((await owner.get('/api/admin/orders')).status).toBe(200);

    const r = await resetTwoFactor(prisma, ' Owner@Example.ru ');
    expect(r).toMatchObject({ email: 'owner@example.ru', hadTwoFactor: true, sessionsClosed: 1 });
    const u = await prisma.user.findUniqueOrThrow({ where: { email: 'owner@example.ru' } });
    expect(u.totpEnabledAt).toBeNull();
    expect(u.totpSecret).toBeNull();
    expect((await owner.get('/api/auth/me')).status).toBe(401);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'auth.2fa.reset' } });
    expect(audit).toMatchObject({ actorId: null, entityId: u.id });

    // Вход по паролю без кода, затем — только настройка кода
    const again = agent(app);
    expect((await again.post('/api/auth/login').set('Origin', ORIGIN).send({ email: 'owner@example.ru', password: PASSWORD }).expect(200)).body.user.twofaSetupRequired).toBe(true);
    expect((await again.get('/api/admin/orders')).body.code).toBe('twofa_setup_required');

    await expect(resetTwoFactor(prisma, 'nobody@example.ru')).rejects.toThrow(/не найден/);
  });

  it('скрипт сброса на сервере пишет и письмо хозяину аккаунта', async () => {
    await prisma.user.create({ data: { email: 'owner@example.ru', role: 'admin', emailVerifiedAt: new Date(), passwordHash: '-', totpSecret: newTotpSecret(), totpEnabledAt: new Date() } });
    const run = () => execFileSync('npx', ['tsx', 'scripts/reset-2fa.ts', 'owner@example.ru'], { cwd: resolve(__dirname, '..'), encoding: 'utf8', env: process.env });
    const out = run();
    expect(out).toMatch(/код входа сброшен, закрыто сессий: 0/);
    expect(out).toMatch(/→ owner@example\.ru · Изменился вход в аккаунт[\s\S]*Код входа в ваш аккаунт сброшен/);
    expect((await prisma.user.findUniqueOrThrow({ where: { email: 'owner@example.ru' } })).totpEnabledAt).toBeNull();
    // Сбрасывать нечего — и письма нет
    const again = run();
    expect(again).toMatch(/и так был выключен/);
    expect(again).not.toMatch(/Изменился вход/);
  });
});
