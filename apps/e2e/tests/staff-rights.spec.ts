import type { APIRequestContext, Browser } from '@playwright/test';
import { appCode, audit, expect, expectNoHorizontalScroll, newPassword, test, uniqueEmail } from './fixtures';

const ADMIN = 'demo.admin@example.ru';
const PHONE = { width: 360, height: 780 };
const DESKTOP = { width: 1440, height: 1000 };

/** Запрос как со страницы сайта; ошибка роняет тест с ответом сервера */
async function post(ctx: APIRequestContext, baseURL: string, path: string, data: object = {}) {
  const r = await ctx.post(`/api${path}`, { data, headers: { Origin: baseURL }, failOnStatusCode: false });
  expect(r.ok(), `${path}: ${r.status()} ${(await r.text()).slice(0, 200)}`).toBe(true);
  return r.json();
}

const visitor = async (browser: Browser, baseURL: string, viewport = DESKTOP) => {
  const ctx = await browser.newContext({ baseURL, viewport, extraHTTPHeaders: { 'X-Forwarded-For': `10.81.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` } });
  await ctx.addInitScript(() => localStorage.setItem('cookie-consent', 'essential'));
  return ctx;
};
const owner = async (browser: Browser, baseURL: string, viewport = DESKTOP) => {
  const ctx = await visitor(browser, baseURL, viewport);
  await post(ctx.request, baseURL, '/auth/login', { email: ADMIN, password: process.env.E2E_DEMO_PASSWORD });
  return ctx;
};

// Войти поддержкой на стенде нельзя: пароль ей приходит письмом. Какие строки ей закрыты, решает сервер
// (staff-rights.e2e.test.ts в API), а здесь — что экран слушается его ответа
test('«Пользователи» у поддержки: у владельца кабинета и сотрудника площадки нет кнопок, есть причина', async ({ browser, baseURL }) => {
  const ctx = await owner(browser, baseURL!);
  const page = await ctx.newPage();
  const row = (email: string, role: string, allowed: boolean, self = false) => ({
    id: crypto.randomUUID(), email, role, phone: null, orders: 0, lastActiveAt: new Date().toISOString(), createdAt: new Date().toISOString(), blockedAt: null, blockReason: null, suppliers: [], self, can: { export: allowed, block: allowed, remove: allowed, resetCode: false },
  });
  await page.route('**/api/admin/users?*', (route) =>
    route.fulfill({ json: [row('pokupatel@example.ru', 'buyer', true), row('vladelec@example.ru', 'supplier_staff', false), row('sotrudnik@example.ru', 'admin', false), row('ya@example.ru', 'admin', false, true)] }),
  );
  await page.goto('/admin/users');
  const line = (email: string) => page.getByRole('row').filter({ hasText: email });
  await expect(line('pokupatel@').getByRole('button', { name: 'Заблокировать' })).toBeVisible();
  await expect(line('pokupatel@').getByRole('button', { name: 'Удалить' })).toBeVisible();
  for (const [email, why] of [['vladelec@', 'Владельцем кабинета поставщика распоряжается владелец площадки'], ['sotrudnik@', 'Сотрудником площадки распоряжается её владелец'], ['ya@', 'Это вы']] as const) {
    await expect(line(email)).toContainText(why);
    await expect(line(email).getByRole('button')).toHaveCount(0);
    await expect(line(email).getByRole('link', { name: 'Выгрузить' })).toHaveCount(0);
  }
  await audit(page);
  await ctx.close();
});

test('владелец площадки сбрасывает код входа сотруднику: сначала просьба позвонить, потом сброс', async ({ browser, baseURL }) => {
  const ctx = await owner(browser, baseURL!);
  // Свой сотрудник на один тест: демо-аккаунты общие
  const email = uniqueEmail();
  const password = newPassword();
  const person = await visitor(browser, baseURL!);
  await post(person.request, baseURL!, '/auth/register', { email, password, passwordRepeat: password, acceptTerms: true });
  const { secret } = await post(person.request, baseURL!, '/auth/totp/setup', { password });
  await post(person.request, baseURL!, '/auth/totp/enable', { code: appCode(secret) });
  const staff = (await post(ctx.request, baseURL!, '/admin/system/staff', { email, staffRole: 'stylist' })) as { id: string; email: string }[];
  const page = await ctx.newPage();
  try {
    await page.goto('/admin/system');
    const own = page.getByRole('row').filter({ hasText: ADMIN });
    await expect(own).toBeVisible();
    await expect(own.getByRole('button', { name: /^Сбросить код входа/ })).toHaveCount(0);

    const open = page.getByRole('button', { name: `Сбросить код входа: ${email}` });
    await open.click();
    const dialog = page.getByRole('dialog', { name: 'Сбросить код входа?' });
    await expect(dialog).toContainText(email);
    await expect(dialog).toContainText('Сначала позвоните этому человеку');
    await audit(page);
    await page.setViewportSize(PHONE);
    await expectNoHorizontalScroll(page);
    await dialog.getByRole('button', { name: 'Отмена' }).click();
    await expect(dialog).toBeHidden();
    expect((await person.request.get('/api/auth/me')).status()).toBe(200);

    await open.click();
    await dialog.getByRole('button', { name: 'Сбросить код' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(`Код входа сброшен: ${email}`)).toBeVisible();
    await expect(open).toHaveCount(0);
    expect((await person.request.get('/api/auth/me', { failOnStatusCode: false })).status()).toBe(401);
  } finally {
    await post(ctx.request, baseURL!, `/admin/system/staff/${staff.find((u) => u.email === email)!.id}/revoke`);
    await ctx.close();
    await person.close();
  }
});

test('код остался у покупателя: выключает его в профиле сам, а без телефона — владелец площадки в «Пользователях»', async ({ browser, baseURL }) => {
  const email = uniqueEmail();
  const password = newPassword();
  const person = await visitor(browser, baseURL!, PHONE);
  await post(person.request, baseURL!, '/auth/register', { email, password, passwordRepeat: password, acceptTerms: true });
  const mine = await person.newPage();
  await mine.goto('/account');
  await expect(mine.getByRole('heading', { name: 'Аккаунт' })).toBeVisible();
  await expect(mine.getByRole('heading', { name: 'Вход с кодом' })).toHaveCount(0);
  // Включают код в кабинете или админке; здесь — так, будто человек там раньше работал
  const turnOn = async () => {
    const { secret } = await post(person.request, baseURL!, '/auth/totp/setup', { password });
    await post(person.request, baseURL!, '/auth/totp/enable', { code: appCode(secret) });
    return secret as string;
  };
  const secret = await turnOn();
  await mine.reload();
  await expect(mine.getByRole('heading', { name: 'Вход с кодом' })).toBeVisible();
  await expect(mine.getByText('Если телефон потеряется, напишите в поддержку')).toBeVisible();
  await expectNoHorizontalScroll(mine);
  await audit(mine);
  await mine.getByRole('button', { name: 'Выключить вход с кодом' }).click();
  await mine.getByLabel('Код из приложения').fill(appCode(secret));
  await mine.keyboard.press('Enter');
  await expect(mine.getByText('Вход с кодом выключен.').first()).toBeVisible();

  await turnOn();
  const ctx = await owner(browser, baseURL!, PHONE);
  const page = await ctx.newPage();
  await page.goto('/admin/users');
  await page.getByLabel('Поиск').fill(email);
  await page.keyboard.press('Enter');
  const reset = page.getByRole('row').filter({ hasText: email }).getByRole('button', { name: 'Сбросить код входа' });
  await reset.click();
  const dialog = page.getByRole('dialog', { name: 'Сбросить код входа?' });
  await expect(dialog).toContainText(email);
  await expectNoHorizontalScroll(page);
  await audit(page);
  await dialog.getByRole('button', { name: 'Сбросить код' }).click();
  await expect(page.getByText(`Код входа сброшен: ${email}`)).toBeVisible();
  await expect(reset).toHaveCount(0);
  await audit(page);
  // Прежние входы закрыты, новый — по паролю
  expect((await person.request.get('/api/auth/me', { failOnStatusCode: false })).status()).toBe(401);
  await post(person.request, baseURL!, '/auth/login', { email, password });
  await ctx.close();
  await person.close();
});

test('«Безопасность»: денежным ролям код обязателен, галочку не снять, и сказано почему', async ({ browser, baseURL }) => {
  const ctx = await owner(browser, baseURL!, PHONE);
  const page = await ctx.newPage();
  await page.goto('/admin/system');
  await page.getByRole('button', { name: 'Настройки платформы' }).click();
  for (const name of [/^Владелец/, /^Модератор/, /^Редактор/, /^Поддержка/]) {
    const box = page.getByRole('checkbox', { name });
    await expect(box).toBeChecked();
    await expect(box).toBeDisabled();
  }
  await expect(page.getByRole('checkbox', { name: /^Поддержка — всегда: работает с деньгами/ })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /^Стилист/ })).toBeEnabled();
  await expectNoHorizontalScroll(page);
  await audit(page);
  await ctx.close();
});

for (const [who, email, path] of [['админка', ADMIN, '/admin/security'], ['кабинет поставщика', 'demo.msk@example.ru', '/supplier/settings#security']] as const) {
  test(`включение кода на телефоне, ${who}: пароль, QR-код и ключ, весь путь с клавиатуры`, async ({ browser, baseURL }) => {
    const ctx = await visitor(browser, baseURL!, PHONE);
    await post(ctx.request, baseURL!, '/auth/login', { email, password: process.env.E2E_DEMO_PASSWORD });
    const page = await ctx.newPage();
    // Вход на стенде общий: по-настоящему код не включаем, иначе остальные тесты не войдут
    const sent: unknown[] = [];
    await page.route('**/api/auth/totp/enable', (route) => {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ json: { user: {} } });
    });
    const outside: string[] = [];
    page.on('request', (r) => {
      if (/^https?:/.test(r.url()) && new URL(r.url()).origin !== new URL(baseURL!).origin) outside.push(r.url());
    });
    await page.goto(path);
    await page.getByRole('button', { name: 'Включить вход с кодом' }).press('Enter');
    const password = page.getByLabel('Ваш пароль');
    await expect(password).toBeFocused();
    await password.fill('ne-tot-parol');
    await password.press('Enter');
    await expect(page.getByText('Неверный пароль')).toBeVisible();
    await audit(page);
    await password.fill(process.env.E2E_DEMO_PASSWORD!);
    await password.press('Enter');

    const qr = page.getByRole('img', { name: 'QR-код с ключом для приложения' });
    await expect(qr).toBeVisible();
    const box = (await qr.boundingBox())!;
    expect(box.width, 'мельче телефон не прочитает').toBeGreaterThanOrEqual(200);
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
    await expect(page.getByRole('link', { name: /открыть в нём/ })).toHaveAttribute('href', /^otpauth:\/\/totp\//);
    await expectNoHorizontalScroll(page);
    await audit(page);
    const code = page.getByLabel('Код из приложения');
    await code.fill('12 34');
    await code.press('Enter');
    await expect(code).toHaveAttribute('aria-invalid', 'true');
    expect(sent).toEqual([]);
    await code.fill('123 456');
    await code.press('Enter');
    await expect(page.getByText('Готово: при следующем входе после пароля понадобится код из приложения.')).toBeVisible();
    expect(sent).toEqual([{ code: '123456' }]);
    expect(outside, 'ключ входа не уходит на чужие сайты').toEqual([]);
    await ctx.close();
  });
}
