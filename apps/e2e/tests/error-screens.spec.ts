import { randomInt } from 'node:crypto';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, signIn, test } from './fixtures';

/**
 * Сбой в каждом разделе: русский экран с повтором внутри своего раздела и «Повторить» там, где не загрузился только список.
 * Сбой вызываем с обеих сторон, доступных браузеру: API отвечает 500 или телом, на котором падает сам экран. Сбой сервера сайта
 * (API недоступен, пока он собирает страницу) отсюда не вызвать: подмена ответов работает только для запросов браузера.
 */

const PHONE = { width: 360, height: 780 };
type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>;
const sessions: Record<string, Cookies> = {};

test.beforeAll(async ({ browser, baseURL }) => {
  for (const email of ['demo.admin@example.ru', 'demo.msk@example.ru']) sessions[email] = await login(browser, baseURL!, email);
});

async function login(browser: Browser, baseURL: string, email: string) {
  const ctx = await browser.newContext({ baseURL, extraHTTPHeaders: { 'X-Forwarded-For': `10.77.${randomInt(1, 255)}.${randomInt(1, 255)}` } });
  const res = await ctx.request.post('/api/auth/login', { data: { email, password: process.env.E2E_DEMO_PASSWORD } });
  expect(res.status(), `вход ${email}`).toBe(200);
  const cookies = await ctx.cookies();
  await ctx.close();
  return cookies;
}
const as = (page: Page, who: 'admin' | 'supplier') => page.context().addCookies(sessions[who === 'admin' ? 'demo.admin@example.ru' : 'demo.msk@example.ru']!);

/** Ответ API, на котором экран падает: вместо списка — то, что списком не является */
const broken = (page: Page, url: string, body: unknown) => page.route(url, (r) => r.fulfill({ json: body }));
const failed = (page: Page, url: string | RegExp) => page.route(url, (r) => r.fulfill({ status: 500, json: { statusCode: 500, message: 'Что-то пошло не так. Попробуйте ещё раз.' } }));

async function screen(page: Page, home: { name: string; href: string }) {
  await expect(page.getByRole('heading', { level: 1, name: 'Не получилось загрузить страницу' })).toBeVisible();
  await expect(page.getByRole('link', { name: home.name })).toHaveAttribute('href', home.href);
  await expect(page.getByRole('main')).toHaveCount(1);
  await audit(page);
  const size = page.viewportSize()!;
  await page.setViewportSize(PHONE);
  await expectNoHorizontalScroll(page);
  await page.setViewportSize(size);
}
const again = (page: Page) => page.getByRole('button', { name: 'Попробовать ещё раз' }).click();

test('админка: сбой экрана — меню на месте, повтор открывает раздел', async ({ page }) => {
  await as(page, 'admin');
  await broken(page, '**/api/admin/orders?*', [{}]);
  await page.goto('/admin/orders');
  await screen(page, { name: 'На главную админки', href: '/admin' });
  await expect(page.getByRole('link', { name: 'Поставщики', exact: true })).toBeVisible();
  await page.unroute('**/api/admin/orders?*');
  await again(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Заказы и платежи' })).toBeVisible();
});

test('кабинет поставщика: сбой экрана — меню на месте, повтор открывает раздел', async ({ page }) => {
  await as(page, 'supplier');
  await broken(page, '**/api/supplier/orders?*', { items: 1 });
  await page.goto('/supplier/orders');
  await screen(page, { name: 'На главную кабинета', href: '/supplier' });
  await expect(page.getByRole('navigation', { name: 'Кабинет поставщика' })).toBeVisible();
  await page.unroute('**/api/supplier/orders?*');
  await again(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Заказы', exact: true })).toBeVisible();
});

test('анкета: сбой экрана — ответы на месте, повтор возвращает на тот же шаг', async ({ page }) => {
  await signIn(page);
  await page.goto('/quiz/1');
  await page.getByRole('button', { name: 'Женский' }).click();
  await page.getByLabel('Имя').fill('Анна');
  await page.getByLabel('Возраст').fill('30');
  await page.getByRole('button', { name: 'Далее →' }).click();
  await expect(page).toHaveURL(/\/quiz\/2$/);

  // Портим только фотографии: ответы и их запись — настоящие
  await page.route('**/api/me/profile', async (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { ...(await (await r.fetch()).json()), photos: 1 } }) : r.fallback()));
  await page.goto('/quiz/6');
  await screen(page, { name: 'К началу анкеты', href: '/quiz/1' });
  await expect(page.getByText('Ответы с пройденных шагов сохранены')).toBeVisible();
  await page.unroute('**/api/me/profile');
  await again(page);
  await expect(page.getByText('6 из 6')).toBeVisible();
  // Обещание на экране — правда: пройденный шаг заполнен
  await page.goto('/quiz/1');
  await expect(page.getByLabel('Имя')).toHaveValue('Анна');
});

test('премиум: сбой экрана — своя тёмная тема, повтор возвращает на тот же шаг', async ({ page }) => {
  await broken(page, '**/api/premium/answers', { userId: 'x', answers: {}, completed: false });
  await broken(page, '**/api/me/profile', { photos: 1 });
  await page.goto('/premium/quiz/6');
  await screen(page, { name: 'К премиум-коллекции', href: '/premium' });
  await expect(page.getByRole('link', { name: /premium — на главную премиум-раздела/ })).toBeVisible();
  await page.unroute('**/api/premium/answers');
  await page.unroute('**/api/me/profile');
  await again(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Не получилось загрузить страницу' })).toBeHidden();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

/** Список не загрузился: [раздел, его запрос, что увидит человек после повтора, чего не должно быть при сбое] */
const LISTS: Record<'admin' | 'supplier', [string, string, RegExp, string?][]> = {
  admin: [
    ['/admin/orders', '**/api/admin/orders?*', /№ |Заказов не найдено/, 'Заказов не найдено.'],
    ['/admin/users', '**/api/admin/users?*', /@example\.ru/, 'Никого не нашли.'],
    ['/admin/suppliers', '**/api/admin/suppliers?*', /ИНН/, 'Поставщиков не найдено.'],
    ['/admin/moderation', '**/api/admin/moderation?*', /Очередь|Выбрать|ждёт|нет/i],
    ['/admin/premium', '**/api/admin/premium?*', /Заявок нет|№/, 'Заявок нет.'],
    ['/admin/search', '**/api/admin/search/empty?*', /Запросов: /],
    ['/admin/system', '**/api/admin/system/staff', /demo\.admin@example\.ru/],
    ['/admin/dictionaries', '**/api/admin/dictionaries', /Категории · \d+/],
  ],
  supplier: [
    ['/supplier', '**/api/supplier/orders?status=action', /Сейчас всё обработано|Номер/, 'Сейчас всё обработано.'],
    ['/supplier/orders', '**/api/supplier/orders?*', /Номер/],
    ['/supplier/products', '**/api/supplier/products?*', /Товары · \d+/],
    ['/supplier/payouts', '**/api/supplier/payouts?*', /Комиссия платформы/],
    ['/supplier/settings', '**/api/supplier/notifications/settings', /Telegram/],
  ],
};
for (const who of ['admin', 'supplier'] as const) {
  test(`${who === 'admin' ? 'админка' : 'кабинет поставщика'}: список не загрузился — сообщение с повтором, а не «пусто»`, async ({ page }) => {
    test.setTimeout(600_000);
    await as(page, who);
    for (const [path, url, good, lie] of LISTS[who]) {
      await test.step(path, async () => {
        await failed(page, url);
        await page.goto(path);
        const retry = page.getByRole('alert').getByRole('button', { name: 'Повторить' });
        await expect(retry).toBeVisible();
        if (lie) await expect(page.getByText(lie)).toBeHidden();
        await expect(page.getByText('Загружаем…')).toBeHidden();
        await page.unroute(url);
        await retry.click();
        await expect(retry).toBeHidden();
        await expect(page.getByText(good).first()).toBeVisible();
      });
    }
    // Сообщение с кнопкой — на последнем экране ещё раз: доступность и узкий экран
    const [path, url] = LISTS[who].at(-1)!;
    await failed(page, url);
    await page.setViewportSize(PHONE);
    await page.goto(path);
    await expect(page.getByRole('alert').getByRole('button', { name: 'Повторить' })).toBeVisible();
    await expectNoHorizontalScroll(page);
    await audit(page);
  });
}
