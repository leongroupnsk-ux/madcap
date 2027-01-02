import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '../src/auth/session.service';
import { totpCode } from '../src/auth/totp';
import { PrismaService } from '../src/common/prisma.service';
import { ipNet } from '../src/common/rate-limit.service';
import { RedisService } from '../src/common/redis.service';
import { ORIGIN, PASSWORD, agent, bootApp, mails, makeUser, nextCode, resetDb, tokenFrom, type Agent } from './helpers';

/** Лимиты входа и писем: подбор останавливаем, но чужие попытки не закрывают вход владельцу аккаунта */
describe('лимиты входа', () => {
  const EMAIL = 'elena@example.ru';
  const GHOST = 'ghost@example.ru';
  const NEW = 'another-horse-2';
  let app: INestApplication;
  let prisma: PrismaService;
  let n = 0;

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
  });
  beforeEach(() => resetDb(app));
  afterAll(() => app.close());

  /** Новый браузер с нового адреса */
  const stranger = (ip = `10.20.${Math.floor(++n / 250)}.${n % 250}`) => agent(app).set('X-Forwarded-For', ip) as unknown as Agent;
  const post = (a: Agent, url: string, body: object = {}) => a.post(url).set('Origin', ORIGIN).send(body);
  const login = (a: Agent, password = PASSWORD, email = EMAIL, totp?: string) => post(a, '/api/auth/login', { email, password, totp });
  const wrong = (a: Agent, email = EMAIL) => login(a, 'wrong-password', email);
  const forgot = (a: Agent, email = EMAIL) => post(a, '/api/auth/forgot-password', { email });
  const reset = (a: Agent, token: string, password = NEW) => post(a, '/api/auth/reset-password', { token, password, passwordRepeat: password });
  const logout = (a: Agent) => post(a, '/api/auth/logout').expect(204);
  const forget = () => app.get(RedisService).client.flushdb();
  const letters = (text: string) => mails(app).filter((m) => m.to === EMAIL && m.text.includes(text));
  /** 30 неверных паролей с шести адресов */
  async function attack(email = EMAIL) {
    for (let i = 0; i < 6; i++) {
      const a = stranger();
      for (let j = 0; j < 5; j++) await wrong(a, email).expect(401);
    }
  }

  it('подбор с многих адресов закрывает вход только незнакомым браузерам, владелец входит из своего', async () => {
    const owner = await makeUser(app, EMAIL);
    await logout(owner);
    await attack();
    const res = await login(stranger());
    expect([res.status, res.body.message]).toEqual([429, 'Слишком много попыток. Повторите через 15 мин.']);
    await login(owner).expect(200);
    // Удачный вход владельца не открывает дорогу подбирающему
    expect((await login(stranger())).status).toBe(429);
  });

  it('вход по ссылке из письма и регистрация тоже делают браузер знакомым', async () => {
    const registered = stranger();
    await post(registered, '/api/auth/register', { email: EMAIL, password: PASSWORD, passwordRepeat: PASSWORD, acceptTerms: true }).expect(201);
    const phone = stranger();
    await forgot(phone).expect(204);
    await reset(phone, tokenFrom(letters('/reset-password').at(-1)!.text)).expect(200);
    await logout(phone);
    await attack();
    await login(phone, NEW).expect(200);
    // Новый пароль задали на телефоне, но и прежний браузер остаётся знакомым
    await login(registered, NEW).expect(200);
  });

  it('у знакомого браузера своих пять попыток, и чужим они не мешают', async () => {
    const owner = await makeUser(app, EMAIL);
    for (let i = 0; i < 4; i++) await wrong(owner).expect(401);
    await login(owner).expect(200);
    // Верный пароль обнуляет счёт
    for (let i = 0; i < 5; i++) await wrong(owner).expect(401);
    expect((await login(owner)).status).toBe(429);
    await login(stranger()).expect(200);
  });

  it('с одного адреса общий предел не исчерпать, и соседу по адресу он не мешает войти в другой аккаунт', async () => {
    await makeUser(app, EMAIL);
    await makeUser(app, 'anna@example.ru');
    await forget();
    const a = stranger('10.21.0.1');
    for (let i = 0; i < 15; i++) expect((await wrong(a)).status).toBe(i < 5 ? 401 : 429);
    await login(stranger()).expect(200);
    await login(stranger('10.21.0.1'), PASSWORD, 'anna@example.ru').expect(200);
  });

  it('по отказам не узнать, есть ли такой аккаунт: счёт и ответы одинаковые', async () => {
    const owner = await makeUser(app, EMAIL);
    await forget();
    const seen = async (email: string) => {
      const out: unknown[] = [];
      const note = (r: { status: number; body: unknown }) => out.push([r.status, r.body]);
      const first = stranger();
      for (let i = 0; i < 7; i++) note(await wrong(first, email));
      for (let i = 0; i < 6; i++) {
        const a = stranger();
        for (let j = 0; j < 5; j++) note(await wrong(a, email));
      }
      for (let i = 0; i < 5; i++) {
        const a = stranger();
        for (let j = 0; j < 4; j++) note(await forgot(a, email));
      }
      return out;
    };
    expect(await seen(GHOST)).toEqual(await seen(EMAIL));
    // Браузер, знакомый по своему аккаунту, для чужого — незнакомый
    expect((await wrong(owner, GHOST)).status).toBe(429);
  });

  it('отметка браузера: чужая, испорченная и бессмысленная не подходит, выход её не снимает, для нескольких аккаунтов она общая', async () => {
    const shared = await makeUser(app, EMAIL);
    await makeUser(app, 'anna@example.ru');
    await login(shared, PASSWORD, 'anna@example.ru').expect(200);
    await logout(shared);
    const res = await login(stranger());
    const cookie = (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('known='))!;
    expect(cookie).toMatch(/^known=[\w-]{22}\.[\w-]{43}; Max-Age=15552000; Path=\/api\/auth; Expires=.*; HttpOnly; SameSite=Lax$/);
    const value = cookie.slice('known='.length, cookie.indexOf(';'));
    await attack();
    await attack('anna@example.ru');
    const withCookie = (v: string, email = EMAIL) => agent(app).post('/api/auth/login').set('Origin', ORIGIN).set('X-Forwarded-For', `10.22.0.${++n % 250}`).set('Cookie', `known=${v}`).send({ email, password: PASSWORD });
    expect((await withCookie(value)).status).toBe(200);
    const [browser, mark] = value.split('.');
    for (const bad of [browser!, `${browser}.${'A'.repeat(43)}`, `${'A'.repeat(22)}.${mark}`, `${browser}.${'%D0%B6'.repeat(43)}`, '', '...', 'j%3A%7B%22a%22%3A1%7D']) expect((await withCookie(bad)).status, bad).toBe(429);
    expect((await withCookie(value, 'anna@example.ru')).status).toBe(429);
    await login(shared).expect(200);
    await login(shared, PASSWORD, 'anna@example.ru').expect(200);
  });

  describe('код входа после верного пароля', () => {
    const code = async () => totpCode((await prisma.user.findUniqueOrThrow({ where: { email: EMAIL } })).totpSecret!);
    /** Неверный, но похожий на настоящий */
    const bad = async () => String((Number(await code()) + 500_000) % 1_000_000).padStart(6, '0');

    it('подбор с разных адресов упирается в общий предел, а из своего браузера владелец входит', async () => {
      const owner = await makeUser(app, EMAIL, 'buyer', { twofa: true });
      await logout(owner);
      for (let i = 0; i < 10; i++) {
        const res = await login(stranger(), PASSWORD, EMAIL, await bad());
        expect([res.status, res.body.code, res.body.errors]).toEqual([401, 'totp_required', { totp: 'Неверный код' }]);
      }
      const res = await login(stranger(), PASSWORD, EMAIL, await code());
      expect([res.status, res.body.message]).toEqual([429, 'Слишком много попыток. Повторите через 60 мин.']);
      // Вопрос «введите код» попыткой не считается, а верный код из своего браузера подходит
      for (let i = 0; i < 6; i++) expect((await login(owner)).body.code).toBe('totp_required');
      for (let i = 0; i < 4; i++) expect((await login(owner, PASSWORD, EMAIL, await bad())).status).toBe(401);
      await login(owner, PASSWORD, EMAIL, await code()).expect(200);
      for (let i = 0; i < 5; i++) expect((await login(owner, PASSWORD, EMAIL, await bad())).status).toBe(401);
      expect((await login(owner, PASSWORD, EMAIL, await code())).status).toBe(429);
    });

    it('код подходит один раз: подсмотренный уже не пустит, следующий — пустит', async () => {
      await makeUser(app, EMAIL, 'buyer', { twofa: true });
      const first = await code();
      await login(stranger(), PASSWORD, EMAIL, first).expect(200);
      const again = await login(stranger(), PASSWORD, EMAIL, first);
      const text = 'Этот код уже использован. Дождитесь следующего: он меняется каждые 30 секунд.';
      expect([again.status, again.body.code, again.body.message, again.body.errors]).toEqual([401, 'totp_required', text, { totp: text }]);
      await login(stranger(), PASSWORD, EMAIL, nextCode((await prisma.user.findUniqueOrThrow({ where: { email: EMAIL } })).totpSecret!)).expect(200);
    });

    it('включили код: знакомым остаётся только браузер, где его ввели', async () => {
      const owner = await makeUser(app, EMAIL);
      const other = stranger();
      await login(other).expect(200);
      const { secret } = (await post(owner, '/api/auth/totp/setup', { password: PASSWORD }).expect(201)).body as { secret: string };
      await post(owner, '/api/auth/totp/enable', { code: totpCode(secret) }).expect(200);
      await logout(owner);
      for (let i = 0; i < 10; i++) expect((await login(stranger(), PASSWORD, EMAIL, await bad())).status).toBe(401);
      expect((await login(other, PASSWORD, EMAIL, await code())).status).toBe(429);
      await login(owner, PASSWORD, EMAIL, await code()).expect(200);
    });
  });

  it('Redis не отвечает: считаем в памяти по тем же правилам', async () => {
    const owner = await makeUser(app, EMAIL);
    const down = vi.spyOn(app.get(RedisService), 'soft').mockResolvedValue(null);
    try {
      await attack();
      expect((await login(stranger())).status).toBe(429);
      for (let i = 0; i < 4; i++) await wrong(owner).expect(401);
      await login(owner).expect(200);
      for (let i = 0; i < 5; i++) await wrong(owner).expect(401);
      expect((await login(owner)).status).toBe(429);
    } finally {
      down.mockRestore();
    }
  });

  it('IPv6 считается сетью /64', async () => {
    expect(['::ffff:203.0.113.7', '203.0.113.7', '2001:db8:1:2:3:4:5:6', '2001:0DB8:1:2::1', '2001:db8::7', '::1', 'unknown', EMAIL].map(ipNet)).toEqual([
      '203.0.113.7', '203.0.113.7', '2001:db8:1:2::/64', '2001:db8:1:2::/64', '2001:db8:0:0::/64', '0:0:0:0::/64', 'unknown', EMAIL,
    ]);
    await makeUser(app, EMAIL);
    for (let i = 1; i <= 5; i++) await wrong(stranger(`2001:db8:1:2::${i}`)).expect(401);
    expect((await login(stranger('2001:db8:1:2:ffff::9'))).status).toBe(429);
    await login(stranger('2001:db8:1:3::1')).expect(200);
  });

  describe('письма', () => {
    it('«Забыли пароль?»: чужие запросы ограничены, владелец свою ссылку получает, и прежние ссылки работают', async () => {
      const owner = await makeUser(app, EMAIL);
      await logout(owner);
      const first = stranger();
      for (let i = 0; i < 3; i++) await forgot(first).expect(204);
      expect((await forgot(first)).body.message).toBe('Слишком много попыток. Повторите через 60 мин.');
      for (let i = 0; i < 7; i++) await forgot(stranger()).expect(204);
      expect((await forgot(stranger())).status).toBe(429);
      expect(letters('/reset-password')).toHaveLength(10);

      await forgot(owner).expect(204);
      const links = letters('/reset-password').map((m) => tokenFrom(m.text));
      expect(new Set(links).size).toBe(11);
      // Работает и самая первая ссылка; задан пароль — остальные гаснут
      await reset(stranger(), links[0]!).expect(200);
      for (const t of links) expect((await reset(stranger(), t, PASSWORD)).status).toBe(400);
      await login(owner, NEW).expect(200);
    });

    it('две ссылки открыли одновременно: пароль задаёт одна', async () => {
      await makeUser(app, EMAIL);
      for (let i = 0; i < 4; i++) await forgot(stranger()).expect(204);
      const res = await Promise.all(letters('/reset-password').map((m, i) => reset(stranger(), tokenFrom(m.text), `${NEW}-${i}`)));
      expect(res.map((r) => r.status).sort()).toEqual([200, 400, 400, 400]);
      const won = res.findIndex((r) => r.status === 200);
      await login(stranger(), `${NEW}-${won}`).expect(200);
    });

    it('подтверждение почты: три повтора в час, дальше — сколько ждать; первая ссылка продолжает работать', async () => {
      const a = stranger();
      await post(a, '/api/auth/register', { email: EMAIL, password: PASSWORD, passwordRepeat: PASSWORD, acceptTerms: true }).expect(201);
      for (let i = 0; i < 3; i++) await post(a, '/api/auth/resend-verification').expect(204);
      const res = await post(a, '/api/auth/resend-verification');
      expect([res.status, res.body.message]).toEqual([429, 'Слишком много попыток. Повторите через 60 мин.']);
      expect(letters('/verify-email')).toHaveLength(4);
      await post(stranger(), '/api/auth/verify-email', { token: tokenFrom(letters('/verify-email')[0]!.text) }).expect(204);
      expect((await a.get('/api/auth/me')).body.user.emailVerified).toBe(true);
    });
  });

  it('пароль сменили, пока проверялся прежний: вход с ним не появляется', async () => {
    await makeUser(app, EMAIL);
    const before = await prisma.user.findUniqueOrThrow({ where: { email: EMAIL } });
    const a = stranger();
    await forgot(a).expect(204);
    await reset(a, tokenFrom(letters('/reset-password').at(-1)!.text)).expect(200);
    await expect(app.get(SessionService).create(before, { headers: {} } as never, { cookie: () => undefined } as never)).rejects.toMatchObject({ status: 401 });
    expect(await prisma.session.count({ where: { userId: before.id } })).toBe(1);
  });
});
