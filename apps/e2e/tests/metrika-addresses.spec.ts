import type { Page } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, test } from './fixtures';

/**
 * Что уходит в Яндекс Метрику. Стенду нужен номер счётчика — API с METRIKA_ID=12345678; сам tag.js подменяем записью вызовов,
 * поэтому в Метрику ничего не отправляется. Настоящий скрипт берёт адрес страницы и сам, из строки браузера и
 * document.referrer, поэтому записываем и их — на каждый вызов и на каждый клик, как карта кликов.
 */
const TOKEN = 'Zb3-k_9xQw7TtR2LmN5vYc8PdF1hJ6sG4aEoUi0BqKM';
const TAG = `(() => {
  const record = (...args) => window.metrikaCall(JSON.stringify({ args: args.filter((a) => typeof a !== 'function'), href: location.href, referrer: document.referrer }));
  const click = () => record('click');
  const queue = window.ym?.a ?? [];
  window.ym = (...args) => {
    record(...args);
    if (args[1] === 'init') addEventListener('click', click, true);
    if (args[1] === 'destruct') removeEventListener('click', click, true);
    args.filter((a) => typeof a === 'function').forEach((done) => done());
  };
  queue.forEach((args) => window.ym(...args));
})()`;

type Call = { args: unknown[]; href: string; referrer: string };
/** Просмотры: адрес и источник */
const hits = (calls: Call[]) => calls.filter((c) => c.args[1] === 'hit').map((c) => [c.args[2], (c.args[3] as { referer?: string }).referer]);

async function record(page: Page, consent = true) {
  const calls: Call[] = [];
  await page.exposeFunction('metrikaCall', (call: string) => void calls.push(JSON.parse(call)));
  await page.route('https://mc.yandex.ru/**', (r) => r.fulfill({ contentType: 'text/javascript', body: TAG }));
  if (consent) await page.addInitScript(() => localStorage.setItem('cookie-consent', 'all'));
  return calls;
}

test.use({ acceptCookies: false });

test.beforeEach(async ({ request }) => {
  const { metrikaId } = await (await request.get('/api/public-config')).json();
  test.skip(!metrikaId, 'у стенда нет номера счётчика: запустите API с METRIKA_ID=12345678');
});

test('страницы ссылок из писем: кода нет ни в одном вызове, ни в адресе, ни в источнике следующей страницы', async ({ page, baseURL }) => {
  const calls = await record(page);
  const pages: [string, string, boolean][] = [
    ['/reset-password', 'Новый пароль', true],
    ['/verify-email', 'Ссылка не сработала', true],
    ['/unsubscribe', 'Ссылка не сработала', true],
    ['/restock/unsubscribe', 'Ссылка не сработала', true],
    ['/review-invites/unsubscribe', 'Ссылка не сработала', false],
    ['/supplier/invite', 'Задайте пароль', false],
  ];
  for (const [path, title, counter] of pages) {
    await page.route('**/api/**/*unsubscribe', (r) => r.fulfill({ status: 400, json: { message: 'Ссылка недействительна.' } }));
    await page.route('**/api/auth/verify-email', (r) => r.fulfill({ status: 400, json: { message: 'Ссылка недействительна.' } }));
    calls.length = 0;
    await page.goto(`${path}?token=${TOKEN}`);
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
    expect(page.url(), path).not.toContain(TOKEN);
    if (counter) await expect.poll(() => hits(calls), path).toEqual([[baseURL + path, undefined]]);
    // Логотип ведёт на главную без перезагрузки: там счётчик берёт источником прошлую страницу
    await page.getByRole('link', { name: /на главную$/ }).first().click();
    await expect(page).toHaveURL(`${baseURL}/`);
    await expect.poll(() => hits(calls).at(-1)?.[0], path).toBe(`${baseURL}/`);
    if (counter) expect(hits(calls).at(-1)![1], path).toBe(baseURL + path);
    expect(calls.length, path).toBeGreaterThan(1);
    expect(JSON.stringify(calls), path).not.toContain(TOKEN);
  }
});

test('адрес страницы из письма открыли в другом браузере: понятно, что делать, и метки в аналитике нет', async ({ page, baseURL }) => {
  const calls = await record(page);
  await page.goto('/reset-password?link=000000000000');
  await expect(page.getByRole('heading', { level: 1, name: 'Восстановление пароля' })).toBeVisible();
  await expect(page.getByText('Откройте ссылку из письма ещё раз или введите email — пришлём новую.')).toBeVisible();
  await expect.poll(() => hits(calls)).toEqual([[`${baseURL}/reset-password`, undefined]]);
});

test('ссылка открыта в новой вкладке со страницы из письма: источник — без кода', async ({ page, context, baseURL }) => {
  await page.goto(`/reset-password?token=${TOKEN}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Новый пароль' })).toBeVisible();
  const opened = context.waitForEvent('page');
  await page.evaluate(() => void window.open('/login'));
  const tab = await opened;
  const referrer = await tab.evaluate(() => document.referrer);
  expect(referrer).toContain(`${baseURL}/reset-password`);
  expect(referrer).not.toContain(TOKEN);
});

test('согласие дано прямо на странице из письма', async ({ page, baseURL }) => {
  const calls = await record(page, false);
  await page.goto(`/reset-password?token=${TOKEN}&utm_source=mail`);
  await expect(page.getByRole('heading', { level: 1, name: 'Новый пароль' })).toBeVisible();
  expect(calls).toEqual([]);
  await page.getByRole('button', { name: 'Разрешить все' }).click();
  await expect.poll(() => hits(calls)).toEqual([[`${baseURL}/reset-password?utm_source=mail`, undefined]]);
  expect(JSON.stringify(calls)).not.toContain(TOKEN);
});

test('страница из письма переживает обновление и «назад», код доходит до сервера', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const sent: string[] = [];
  await page.route('**/api/auth/reset-password', (r) => {
    sent.push(r.request().postDataJSON().token);
    return r.fulfill({ status: 400, json: { message: 'Ссылка недействительна или устарела. Запросите новую.' } });
  });
  const save = async () => {
    await page.getByLabel('Новый пароль').fill('any-password-1');
    await page.getByLabel('Повторите пароль').fill('any-password-1');
    await page.getByRole('button', { name: 'Сохранить и войти' }).click();
    await expect(page.getByRole('link', { name: 'Запросить ссылку' })).toBeVisible();
  };
  await page.goto(`/reset-password?token=${TOKEN}`);
  await save();
  await page.reload();
  await save();
  await page.getByRole('link', { name: '← Вернуться ко входу' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goBack();
  await save();
  expect(sent).toEqual([TOKEN, TOKEN, TOKEN]);

  // «Запросить ссылку» — уже другая страница: форма с email, а не снова новый пароль
  await page.getByRole('link', { name: 'Запросить ссылку' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Восстановление пароля' })).toBeVisible();
});

test('две ссылки в двух вкладках: после обновления у каждой свой код', async ({ page, context }) => {
  const sent: string[] = [];
  await context.route('**/api/auth/reset-password', (r) => {
    sent.push(r.request().postDataJSON().token);
    return r.fulfill({ status: 400, json: { message: 'Ссылка недействительна или устарела. Запросите новую.' } });
  });
  const second = await context.newPage();
  await page.goto(`/reset-password?token=first-${TOKEN}`);
  await second.goto(`/reset-password?token=second-${TOKEN}`);
  for (const tab of [page, second]) {
    await tab.reload();
    await tab.getByLabel('Новый пароль').fill('any-password-1');
    await tab.getByLabel('Повторите пароль').fill('any-password-1');
    await tab.getByRole('button', { name: 'Сохранить и войти' }).click();
    await expect(tab.getByRole('link', { name: 'Запросить ссылку' })).toBeVisible();
  }
  expect(sent).toEqual([`first-${TOKEN}`, `second-${TOKEN}`]);
});

test('адрес открыт без ссылки из письма: что делать, а не пустая форма', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  for (const path of ['/verify-email', '/unsubscribe', '/restock/unsubscribe', '/review-invites/unsubscribe']) {
    await page.goto(`${path}?link=000000000000`);
    await expect(page.getByRole('alert').filter({ hasText: 'Откройте ссылку из письма ещё раз.' }), path).toBeVisible();
  }
  await page.goto('/supplier/invite');
  await expect(page.getByRole('heading', { level: 1, name: 'Откройте приглашение ещё раз' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await audit(page);
});

test('вход сотрудника и страница заказа: счётчика нет; обычный вход — без адреса возврата', async ({ page, baseURL }) => {
  const calls = await record(page);
  // Гостя со страницы заказа и из админки отправляет на вход — с адресом возврата
  for (const path of ['/account/orders/MK-0000-0000', '/admin/users?q=anna@example.ru']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/login\?next=/);
    await expect(page.getByRole('button', { name: 'Войти' })).toBeVisible();
    await page.waitForLoadState('networkidle');
  }
  expect(calls).toEqual([]);

  await page.goto('/login?next=/checkout');
  await expect.poll(() => hits(calls)).toEqual([[`${baseURL}/login`, undefined]]);
  // В кабинете поставщика счётчика нет: загруженный на витрине скрипт останавливается и больше ничего не собирает
  await page.getByRole('link', { name: 'Поставщик', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Вход для поставщиков' })).toBeVisible();
  await expect.poll(() => calls.at(-1)?.args[1]).toBe('destruct');
  const before = calls.length;
  await page.getByRole('heading', { name: 'Вход для поставщиков' }).click();
  expect(calls).toHaveLength(before);
});
