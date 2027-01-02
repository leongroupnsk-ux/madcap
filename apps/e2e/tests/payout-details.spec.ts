import { randomInt } from 'node:crypto';
import type { Browser } from '@playwright/test';
import { appCode, audit, expect, expectNoHorizontalScroll, test } from './fixtures';

/** Реквизиты выплат: новые отправляют с паролем и кодом, до проверки они ждут рядом с действующими (И4). */

const PHONE = { width: 360, height: 780 };
/** Владелец демо-поставщика «Форма+» — как в supplier-status.spec.ts */
const SELLER = 'demo.spb@example.ru';
const ADMIN = 'demo.admin@example.ru';
const CHANGE = /^(Заполнить|Изменить) →$/;

async function signedIn(browser: Browser, baseURL: string, email: string) {
  const ctx = await browser.newContext({ baseURL, viewport: PHONE, extraHTTPHeaders: { 'X-Forwarded-For': `10.79.${randomInt(1, 255)}.${randomInt(1, 255)}` } });
  await ctx.addInitScript(() => localStorage.setItem('cookie-consent', 'essential'));
  const post = (path: string, body: object = {}) => ctx.request.post(`/api${path}`, { data: body, headers: { Origin: baseURL }, failOnStatusCode: false });
  const r = await post('/auth/login', { email, password: process.env.E2E_DEMO_PASSWORD });
  expect(r.ok(), `вход ${email}: ${r.status()}`).toBe(true);
  return { ctx, post };
}

test('вход с кодом выключен: окно реквизитов ведёт в настройки, а оттуда — обратно к выплатам', async ({ browser, baseURL }) => {
  const seller = await signedIn(browser, baseURL!, SELLER);
  const page = await seller.ctx.newPage();
  await page.goto('/supplier/payouts');
  await page.getByRole('button', { name: CHANGE }).click();
  const dialog = page.getByRole('dialog', { name: 'Реквизиты получателя' });
  await expect(dialog.getByText(/Вход с кодом у вас пока выключен/)).toBeVisible();
  await expect(dialog.getByLabel('Расчётный счёт')).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await audit(page);

  await dialog.getByRole('link', { name: 'Включить вход с кодом' }).click();
  await expect(page).toHaveURL(/\/supplier\/settings\?from=payouts$/);
  await expect(page.getByRole('heading', { name: 'Безопасность' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.getByRole('link', { name: 'Вернуться к реквизитам выплат →' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Выплаты' })).toBeVisible();
  await seller.ctx.close();
});

test('с кодом: заявка ждёт проверки, владелец площадки видит её рядом с действующим счётом, поставщик отзывает', async ({ browser, baseURL }) => {
  const password = process.env.E2E_DEMO_PASSWORD!;
  const seller = await signedIn(browser, baseURL!, SELLER);
  const owner = await signedIn(browser, baseURL!, ADMIN);
  const setup = await seller.post('/auth/totp/setup', { password });
  expect(setup.ok(), `ключ: ${setup.status()}`).toBe(true);
  const { secret } = (await setup.json()) as { secret: string };
  expect((await seller.post('/auth/totp/enable', { code: appCode(secret) })).ok()).toBe(true);
  try {
    const page = await seller.ctx.newPage();
    await page.goto('/supplier/payouts');
    await page.getByRole('button', { name: CHANGE }).click();
    const dialog = page.getByRole('dialog', { name: 'Реквизиты получателя' });
    for (const [label, value] of [['Юрлицо', 'ООО «Форма Плюс»'], ['ИНН', '7707083893'], ['Расчётный счёт', '40702810900000000002'], ['БИК', '044525225'], ['Код из приложения', '12']] as const) await dialog.getByLabel(label).fill(value);
    await dialog.getByRole('button', { name: 'Отправить на проверку' }).click();
    await expect(dialog.getByText('Введите пароль')).toBeVisible();
    await expect(dialog.getByText('Введите 6 цифр из приложения')).toBeVisible();
    await expectNoHorizontalScroll(page);
    await audit(page);

    await dialog.getByLabel('Пароль', { exact: true }).fill('ne-tot-parol');
    await dialog.getByLabel('Код из приложения').fill(appCode(secret));
    await dialog.getByRole('button', { name: 'Отправить на проверку' }).click();
    await expect(dialog.getByRole('alert').filter({ hasText: 'Пароль или код не подошли' })).toBeVisible();

    // Сервер принял код, но отказал по другой причине: второй раз этот код не подойдёт, и в поле его нет
    await page.route('**/api/supplier/payouts/details', (r) => r.fulfill({ status: 400, json: { message: 'Ничего не изменилось: эти реквизиты уже действуют.' } }), { times: 1 });
    await dialog.getByLabel('Пароль', { exact: true }).fill(password);
    await dialog.getByLabel('Код из приложения').fill(appCode(secret));
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('alert').filter({ hasText: 'Ничего не изменилось' })).toBeVisible();
    await expect(dialog.getByLabel('Код из приложения')).toHaveValue('');
    await expect(dialog.getByLabel('Расчётный счёт')).toHaveValue('40702810900000000002');

    await dialog.getByLabel('Код из приложения').fill(appCode(secret));
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Новые реквизиты на проверке: счёт •••• 0002.')).toBeVisible();
    await expectNoHorizontalScroll(page);
    await audit(page);

    const admin = await owner.ctx.newPage();
    await admin.goto('/admin/payouts');
    await admin.getByRole('button', { name: /^Проверить реквизиты: .*Форма/ }).click();
    const review = admin.getByRole('dialog', { name: 'Проверка реквизитов' });
    // Рядом: прежний счёт, на который пока платим, и новый
    await expect(review.getByText('•••• 0001')).toBeVisible();
    await expect(review.getByText('•••• 0002')).toBeVisible();
    await expect(review.getByText(/позвоните поставщику по телефону, который знали до этой заявки/)).toBeVisible();
    await expectNoHorizontalScroll(admin);
    await audit(admin);
    await review.getByRole('button', { name: 'Отклонить' }).click();
    await expect(admin.getByRole('dialog', { name: 'Отклонить реквизиты' })).toBeVisible();
    await audit(admin);

    await page.getByRole('button', { name: 'Отозвать заявку' }).click();
    await page.getByRole('dialog', { name: 'Отозвать заявку?' }).getByRole('button', { name: 'Отозвать' }).click();
    await expect(page.getByText('Новые реквизиты на проверке')).toHaveCount(0);

    // Заявку отозвали, пока окно было открыто: решение не проходит, и страница говорит почему
    const reject = admin.getByRole('dialog', { name: 'Отклонить реквизиты' });
    await reject.getByRole('textbox').fill('Счёт открыт на другую организацию');
    await reject.getByRole('button', { name: 'Отклонить' }).click();
    await expect(admin.getByRole('alert').filter({ hasText: 'Поставщик только что отозвал эту заявку.' })).toBeVisible();
    await expect(admin.getByRole('dialog')).toHaveCount(0);
  } finally {
    // Общий демо-кабинет остаётся без заявки и без кода: иначе в него не войдут другие сценарии
    const { request } = (await (await seller.ctx.request.get('/api/supplier/payouts')).json()) as { request: { id: string } | null };
    if (request) await seller.post(`/supplier/payouts/requests/${request.id}/withdraw`);
    // Код, с которым ушла заявка, второй раз не подойдёт
    expect((await seller.post('/auth/totp/disable', { code: appCode(secret, 1) })).ok(), 'код у демо-кабинета выключен').toBe(true);
    await seller.ctx.close();
    await owner.ctx.close();
  }
});
