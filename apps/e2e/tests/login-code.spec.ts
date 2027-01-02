import type { Page } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, test } from './fixtures';

/**
 * Код входа и отказы в формах входа и нового пароля. Ответы API подменяем: верного кода и ссылки из письма у теста нет.
 * Сами правила — в apps/api/test/reset-code.e2e.test.ts и login-limits.e2e.test.ts.
 */
const PASSWORD = 'any-password-1';
const ASK = { status: 401, json: { message: 'Пароль ещё не сохранён: введите код из приложения', code: 'totp_required' } };
const WRONG = { status: 401, json: { message: 'Неверный код', code: 'totp_required', errors: { totp: 'Неверный код' } } };
const BAD_LINK = { status: 400, json: { message: 'Ссылка недействительна или устарела. Запросите новую.' } };
const TOO_MANY = { status: 429, json: { message: 'Слишком много попыток. Повторите через 15 мин.' } };

type Reply = { status: number; json: object };
/** Ответы по очереди, последний повторяется; возвращает тела запросов */
async function answers(page: Page, path: string, ...replies: Reply[]) {
  const sent: Record<string, unknown>[] = [];
  await page.route(`**/api/auth/${path}`, (r) => {
    sent.push(r.request().postDataJSON() as Record<string, unknown>);
    return r.fulfill(replies[Math.min(sent.length, replies.length) - 1]!);
  });
  return sent;
}
const code = (page: Page) => page.getByLabel('Код из приложения');

test.use({ viewport: { width: 360, height: 780 } });

test('новый пароль: сервер спросил код — введённый пароль остаётся, код отправляется вместе с ним', async ({ page }) => {
  await page.route('**/api/public-config', (r) => r.fulfill({ json: { metrikaId: null, support: { email: 'help@shop.test', phone: null, hours: null } } }));
  const sent = await answers(page, 'reset-password', ASK, WRONG);
  await page.goto('/reset-password?token=test-link-from-the-letter');
  await page.getByLabel('Новый пароль').fill(PASSWORD);
  await page.getByLabel('Повторите пароль').fill(PASSWORD);
  await expect(code(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Сохранить и войти' }).click();

  await expect(page.getByText('Пароль ещё не сохранён: введите код из приложения')).toBeVisible();
  await expect(code(page)).toBeFocused();
  await expect(page.getByLabel('Новый пароль')).toHaveValue(PASSWORD);
  await expect(page.getByRole('link', { name: 'Запросить ссылку' })).toHaveCount(0);
  await expect(page.getByText('Потеряли телефон с приложением?').getByRole('link')).toHaveAttribute('href', 'mailto:help@shop.test');
  await expectNoHorizontalScroll(page);
  await audit(page);

  await code(page).fill('123456');
  await code(page).press('Enter');
  await expect(page.getByText('Неверный код')).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent[0]).not.toHaveProperty('totp');
  expect(sent[1]).toMatchObject({ password: PASSWORD, passwordRepeat: PASSWORD, totp: '123456' });
  await audit(page);
});

test('новый пароль: ссылка не годится — рядом способ получить новую', async ({ page }) => {
  await answers(page, 'reset-password', BAD_LINK);
  await page.goto('/reset-password?token=test-link-from-the-letter');
  await page.getByLabel('Новый пароль').fill(PASSWORD);
  await page.getByLabel('Повторите пароль').fill(PASSWORD);
  await page.getByRole('button', { name: 'Сохранить и войти' }).click();
  await expect(page.getByRole('link', { name: 'Запросить ссылку' })).toHaveAttribute('href', '/reset-password');
  await expect(code(page)).toHaveCount(0);
});

test('приглашение в кабинет: код спрашиваем и здесь, а по негодной ссылке видно, куда идти', async ({ page }) => {
  await answers(page, 'accept-invite', ASK, BAD_LINK);
  await page.goto('/supplier/invite?token=test-link-from-the-letter');
  await page.getByLabel('Пароль', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Повторите пароль').fill(PASSWORD);
  await page.getByRole('button', { name: 'Сохранить и войти' }).click();
  await code(page).fill('123456');
  await page.getByRole('button', { name: 'Сохранить и войти' }).click();
  await expect(page.getByRole('link', { name: 'войдите' })).toHaveAttribute('href', '/supplier/login');
  await expect(page.getByRole('link', { name: 'запросите новую ссылку' })).toHaveAttribute('href', '/reset-password');
  await expectNoHorizontalScroll(page);
  await audit(page);
});

test('попытки кончились: сколько ждать и что можно сделать сразу', async ({ page }) => {
  await answers(page, 'login', TOO_MANY);
  for (const [path, button] of [['/login', 'Войти'], ['/supplier/login', 'Войти в кабинет']] as const) {
    await page.goto(path);
    await page.getByLabel('Email').fill('anna@example.ru');
    await page.getByLabel('Пароль', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: button, exact: true }).click();
    await expect(page.getByText('Слишком много попыток. Повторите через 15 мин.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'задайте новый пароль' })).toHaveAttribute('href', '/reset-password');
    await expectNoHorizontalScroll(page);
  }
  await answers(page, 'forgot-password', TOO_MANY);
  await page.goto('/reset-password');
  await page.getByLabel('Email').fill('anna@example.ru');
  await page.getByLabel('Email').press('Enter');
  await expect(page.getByText('Если письмо уже пришло, откройте ссылку из него: она действует час.')).toBeVisible();
});
