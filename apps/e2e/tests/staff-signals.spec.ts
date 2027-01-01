import type { APIRequestContext, Browser } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, test, uniqueEmail } from './fixtures';

const ADMIN = 'demo.admin@example.ru';
const PHONE = { width: 360, height: 780 };
/** Счётчик у пункта меню: «Заявки поставщиков, ждут: 3» */
const APPLICATIONS = /^Заявки поставщиков/;

/** Запрос как со страницы сайта; ошибка роняет тест с ответом сервера */
async function post(ctx: APIRequestContext, baseURL: string, path: string, data: object = {}) {
  const r = await ctx.post(`/api${path}`, { data, headers: { Origin: baseURL }, failOnStatusCode: false });
  expect(r.ok(), `${path}: ${r.status()} ${(await r.text()).slice(0, 200)}`).toBe(true);
  return r.json();
}

const visitor = async (browser: Browser, baseURL: string) => {
  const ctx = await browser.newContext({ baseURL, viewport: PHONE, extraHTTPHeaders: { 'X-Forwarded-For': `10.79.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` } });
  await ctx.addInitScript(() => localStorage.setItem('cookie-consent', 'essential'));
  return ctx;
};

const inn = () => {
  const d = Array.from({ length: 9 }, (_, i) => (i ? Math.floor(Math.random() * 10) : 7));
  return [...d, ([2, 4, 10, 3, 5, 9, 4, 6, 8].reduce((s, w, i) => s + w * d[i]!, 0) % 11) % 10].join('');
};

test('новая заявка поставщика видна в меню сотрудника, после решения счётчик уменьшается сразу', async ({ browser, baseURL }) => {
  const staff = await visitor(browser, baseURL!);
  await post(staff.request, baseURL!, '/auth/login', { email: ADMIN, password: process.env.E2E_DEMO_PASSWORD });
  const waiting = async () => (await (await staff.request.get('/api/admin/badges?fresh=1')).json()).applications as number;
  const before = await waiting();
  const guest = await visitor(browser, baseURL!);
  const company = `ООО Сигнал ${Date.now()}`;
  const { id } = await post(guest.request, baseURL!, '/supplier-applications', { company, inn: inn(), contactName: 'Ирина', phone: '+7 999 123-45-67', email: uniqueEmail(), assortment: 'халаты', acceptPdn: true });
  expect(await waiting()).toBe(before + 1);

  const page = await staff.newPage();
  // Ссылка из письма ведёт прямо к строке заявки
  await page.goto(`/admin/applications#${id}`);
  await expect(page.locator(`[id="${id}"]`)).toBeInViewport();
  const menu = page.getByRole('button', { name: 'Меню' });
  if (await menu.isVisible()) await menu.click();
  const item = page.getByRole('link', { name: APPLICATIONS });
  await expect(item).toHaveAccessibleName(new RegExp(`ждут: ${before + 1}$`));
  await audit(page);
  await expectNoHorizontalScroll(page);

  page.once('dialog', (d) => d.accept('Проверка счётчика'));
  await page.locator(`[id="${id}"]`).getByRole('button', { name: 'Отклонить' }).click();
  // Ждать минуту до следующего опроса не нужно: меню пересчитывает сразу после решения
  await expect(item).toHaveAccessibleName(before ? new RegExp(`ждут: ${before}$`) : 'Заявки поставщиков', { timeout: 5_000 });
});

test('фильтр заказов живёт в адресе: пункт меню со счётчиком возвращает к ждущим, «Назад» из заказа — к своему фильтру', async ({ browser, baseURL }) => {
  const ctx = await visitor(browser, baseURL!);
  await post(ctx.request, baseURL!, '/auth/login', { email: ADMIN, password: process.env.E2E_DEMO_PASSWORD });
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route('**/api/admin/badges*', (route) => route.fulfill({ json: { orders: 3 } }));
  await page.goto('/admin/orders');
  const item = page.getByRole('navigation').getByRole('link', { name: /^Заказы и платежи.*ждут: 3$/ });
  const chip = (name: string) => page.getByRole('button', { name, exact: true });
  const search = page.getByLabel('Поиск');
  await item.click();
  await expect(page).toHaveURL(/\/admin\/orders\?status=problem$/);
  await expect(chip('Требуют внимания')).toHaveAttribute('aria-pressed', 'true');
  await search.fill('1000');
  await chip('Все').click();
  await expect(page).toHaveURL(/\/admin\/orders$/);
  await expect(search).toHaveValue('1000');
  await item.click();
  await expect(chip('Требуют внимания')).toHaveAttribute('aria-pressed', 'true');
  await expect(search).toHaveValue('');
  // Тот же адрес: поиск всё равно очищается
  await search.fill('1000');
  await item.click();
  await expect(search).toHaveValue('');
  // И список запрашивается заново, даже если менять в нём нечего: счётчик мог вырасти
  await page.waitForLoadState('networkidle');
  await Promise.all([page.waitForRequest(/\/api\/admin\/orders\?q=&status=problem$/), item.click()]);

  // Ответ на прежний фильтр пришёл позже: под новым остаётся свой список
  let late = () => {};
  const held = new Promise<void>((go) => (late = go));
  await page.route(/\/api\/admin\/orders\?q=&status=(cancelled)?$/, async (route) => {
    if (route.request().url().endsWith('cancelled')) return route.fulfill({ json: [] });
    await held;
    return route.fulfill({ json: [{ number: '999999', createdAt: new Date().toISOString(), status: 'paid', paymentStatus: 'succeeded', total: 100, customer: 'Опоздавший', email: 'a@example.ru', shipments: [] }] });
  });
  const asked = page.waitForRequest(/status=$/);
  await chip('Все').click();
  await asked;
  await chip('Отменены').click();
  await expect(page.getByText('Заказов не найдено')).toBeVisible();
  const answered = page.waitForResponse(/status=$/);
  late();
  await answered;
  await expect(page.getByText('Опоздавший')).toHaveCount(0);
  await expect(page.getByText('Заказов не найдено')).toBeVisible();

  await chip('Оплачены').click();
  await expect(page).toHaveURL(/status=paid$/);
  await page.getByRole('table').getByRole('link').first().click();
  await expect(page).toHaveURL(/\/admin\/orders\/\d+/);
  await page.goBack();
  await expect(chip('Оплачены')).toHaveAttribute('aria-pressed', 'true');
});

test('ссылка из письма без входа: после входа открывается та же страница, а не начало админки', async ({ browser, baseURL }) => {
  const ctx = await visitor(browser, baseURL!);
  const page = await ctx.newPage();
  for (const path of ['/admin/orders?status=problem', '/admin/applications#zayavka']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/login\?next=/);
    await page.getByLabel('Email').fill(ADMIN);
    await page.getByLabel('Пароль', { exact: true }).fill(process.env.E2E_DEMO_PASSWORD!);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${path.replace(/[?]/g, '\\?')}$`));
    await ctx.clearCookies();
  }
});

test('настройки сигналов на телефоне: событие выключается с клавиатуры и остаётся выключенным', async ({ browser, baseURL }) => {
  const staff = await visitor(browser, baseURL!);
  await post(staff.request, baseURL!, '/auth/login', { email: ADMIN, password: process.env.E2E_DEMO_PASSWORD });
  const page = await staff.newPage();
  await page.goto('/admin/security');
  const section = page.getByRole('region', { name: 'Уведомления' });
  const box = section.getByRole('checkbox', { name: 'Вопросы стилисту' });
  await expect(box).toBeChecked();
  await box.press('Space');
  await expect(section.getByRole('status')).toHaveText('Сохранено');
  await expectNoHorizontalScroll(page);
  await audit(page);
  await page.reload();
  await expect(box).not.toBeChecked();
  await box.press('Space');
  await expect(section.getByRole('status')).toHaveText('Сохранено');
});
