import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/auth.service';
import { totpCode } from '../src/auth/totp';
import { PrismaService } from '../src/common/prisma.service';
import { RedisService } from '../src/common/redis.service';
import { ORIGIN, PASSWORD, agent, bootApp, mails, makeUser, nextCode, resetDb, tokenFrom, type Agent } from './helpers';

/** Новый пароль по ссылке из письма: код входа он не отменяет */
describe('новый пароль и код входа', () => {
  const EMAIL = 'owner@example.ru';
  const NEW = 'another-horse-2';
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: Agent;

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
  });
  beforeEach(async () => {
    await resetDb(app);
    owner = await makeUser(app, EMAIL, 'admin');
  });
  afterAll(() => app.close());

  const user = () => prisma.user.findUniqueOrThrow({ where: { email: EMAIL } });
  const post = (url: string, body: object) => agent(app).post(url).set('Origin', ORIGIN).send(body);
  const code = async () => totpCode((await user()).totpSecret!);
  const bad = async () => String((Number(await code()) + 500_000) % 1_000_000).padStart(6, '0');
  const link = async () => {
    await post('/api/auth/forgot-password', { email: EMAIL }).expect(204);
    return tokenFrom(mails(app).at(-1)!.text);
  };
  const reset = (token: string, totp?: string, url = '/api/auth/reset-password') => post(url, { token, password: NEW, passwordRepeat: NEW, totp });

  it('после сброса запрашивается код: без него пароль, ссылка и входы остаются прежними', async () => {
    const token = await link();
    const before = await user();
    const refused = async (totp: string | undefined, body: object) => {
      const res = await reset(token, totp);
      expect([res.status, res.body]).toEqual([401, expect.objectContaining({ code: 'totp_required', ...body })]);
      expect(res.headers['set-cookie']).toBeUndefined();
    };
    await refused(undefined, { message: 'Пароль ещё не сохранён: введите код из приложения' });
    await refused('', { message: 'Пароль ещё не сохранён: введите код из приложения' });
    await refused(await bad(), { errors: { totp: 'Неверный код' } });
    expect((await user()).passwordHash).toBe(before.passwordHash);
    await owner.get('/api/admin/orders').expect(200);

    const res = await reset(token, await code());
    expect([res.status, res.body.user]).toEqual([200, expect.objectContaining({ email: EMAIL, totpEnabled: true })]);
    expect((await owner.get('/api/auth/me')).status).toBe(401);
    expect((await reset(token, await code())).status).toBe(400);
    // Вход с новым паролем по-прежнему с кодом
    const login = (totp?: string) => post('/api/auth/login', { email: EMAIL, password: NEW, totp });
    expect((await login()).body.code).toBe('totp_required');
    expect((await login(await code())).body.message).toContain('Этот код уже использован');
    await login(nextCode((await user()).totpSecret!)).expect(200);
  });

  it('пять неверных кодов — пауза для этой формы: ссылка цела, вход с прежним паролем не закрыт', async () => {
    const token = await link();
    for (let i = 0; i < 5; i++) expect((await reset(token, await bad())).status).toBe(401);
    const res = await reset(token, await code());
    expect([res.status, res.body.message]).toEqual([429, 'Слишком много попыток. Повторите через 15 мин.']);
    // Новая ссылка счёт не обнуляет
    expect((await reset(await link(), await code())).status).toBe(429);
    await post('/api/auth/login', { email: EMAIL, password: PASSWORD, totp: await code() }).expect(200);
    await app.get(RedisService).client.flushdb();
    await reset(token, await code()).expect(200);
  });

  it('негодная ссылка о коде не говорит', async () => {
    const token = await link();
    await prisma.authToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    for (const t of [token, 'x'.repeat(43)]) {
      for (const totp of [undefined, await bad(), await code()]) {
        const res = await reset(t, totp);
        expect([res.status, res.body.code, res.body.message]).toEqual([400, undefined, 'Ссылка недействительна или устарела. Запросите новую.']);
      }
    }
  });

  it('приглашение в кабинет код тоже спрашивает', async () => {
    await app.get(AuthService).sendSupplierInvite(await user(), 'ООО «МедТекс»');
    const token = tokenFrom(mails(app).at(-1)!.text);
    expect((await reset(token, undefined, '/api/auth/accept-invite')).body.code).toBe('totp_required');
    await reset(token, await code(), '/api/auth/accept-invite').expect(200);
  });
});
