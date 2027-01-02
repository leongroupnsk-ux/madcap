import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { totpCode } from '../src/auth/totp';
import { PrismaService } from '../src/common/prisma.service';
import { ORIGIN, PASSWORD, agent, bootApp, mails, resetDb, tokenFrom } from './helpers';

/** Настоящий скрипт назначения владельца: права получает хозяин почты, а не тот, кто раньше завёл на неё аккаунт */
describe('scripts/create-admin.ts', () => {
  const EMAIL = 'vladelec@shop.ru';
  let app: INestApplication;
  const run = (email = EMAIL) => execFileSync('npx', ['tsx', 'scripts/create-admin.ts', email], { cwd: resolve(__dirname, '..'), encoding: 'utf8', env: process.env });
  const passwordFrom = (out: string) => out.match(/пароль: (\S+)/i)![1]!;
  const signIn = (password: string, totp?: string) => agent(app).post('/api/auth/login').set('Origin', ORIGIN).send({ email: EMAIL, password, totp });

  beforeAll(async () => {
    app = await bootApp();
  });
  afterAll(() => app.close());
  beforeEach(() => resetDb(app));

  it.each([['не подтверждена', false], ['подтверждена', true]])('аккаунт уже был, почта %s: прежние пароль, вход, код и ссылки из писем не действуют, новый пароль открывает админку', async (_, confirmed) => {
    const stranger = agent(app);
    await stranger.post('/api/auth/register').set('Origin', ORIGIN).send({ email: EMAIL, password: PASSWORD, passwordRepeat: PASSWORD, acceptTerms: true }).expect(201);
    if (confirmed) await agent(app).post('/api/auth/verify-email').set('Origin', ORIGIN).send({ token: tokenFrom(mails(app).filter((m) => m.to === EMAIL).at(-1)!.text) }).expect(204);
    const { body } = await stranger.post('/api/auth/totp/setup').set('Origin', ORIGIN).send({ password: PASSWORD });
    await stranger.post('/api/auth/totp/enable').set('Origin', ORIGIN).send({ code: totpCode(body.secret) });
    await agent(app).post('/api/auth/forgot-password').set('Origin', ORIGIN).send({ email: EMAIL }).expect(204);
    const link = tokenFrom(mails(app).at(-1)!.text);

    const password = passwordFrom(run());
    expect((await stranger.get('/api/auth/me')).status).toBe(401);
    expect((await signIn(PASSWORD)).status).toBe(401);
    expect((await agent(app).post('/api/auth/reset-password').set('Origin', ORIGIN).send({ token: link, password: PASSWORD, passwordRepeat: PASSWORD })).status).toBe(400);
    expect((await signIn(password)).body.user).toMatchObject({ role: 'admin', accessOpen: true, totpEnabled: false });
  });

  it('повторный запуск для работающего администратора ничего у него не сбрасывает', async () => {
    const password = passwordFrom(run());
    expect(run()).toMatch(/пароль прежний/);
    await signIn(password).expect(200);
    expect(await app.get(PrismaService).user.count()).toBe(1);
  });
});
