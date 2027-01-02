import { randomInt } from 'node:crypto';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { audit, buyer, expect, expectNoHorizontalScroll, test } from './fixtures';

/**
 * Отказ API на экранах кабинета, админки и капсулы: сообщение — про то, что случилось, и ведёт дальше. «Повторить» есть только там,
 * где повтор поможет, при сбое не показаны ни «пусто», ни чужие числа, меню раздела остаётся. Сбои самих экранов — error-screens.spec.ts.
 */

const PHONE = { width: 360, height: 780 };
const NOBODY = '00000000-0000-0000-0000-000000000000';
type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>;
const sessions: Partial<Record<'admin' | 'supplier', Cookies>> = {};

test.beforeAll(async ({ browser, baseURL }) => {
  sessions.admin = await login(browser, baseURL!, 'demo.admin@example.ru');
  sessions.supplier = await login(browser, baseURL!, 'demo.msk@example.ru');
});

async function login(browser: Browser, baseURL: string, email: string) {
  const ctx = await browser.newContext({ baseURL, extraHTTPHeaders: { 'X-Forwarded-For': `10.78.${randomInt(1, 255)}.${randomInt(1, 255)}` } });
  const res = await ctx.request.post('/api/auth/login', { data: { email, password: process.env.E2E_DEMO_PASSWORD } });
  expect(res.status(), `вход ${email}`).toBe(200);
  const cookies = await ctx.cookies();
  await ctx.close();
  return cookies;
}
const as = (page: Page, who: 'admin' | 'supplier') => page.context().addCookies(sessions[who]!);

const alert = (page: Page, text: string | RegExp) => page.getByRole('main').getByRole('alert').filter({ hasText: text });
const again = (page: Page) => page.getByRole('button', { name: 'Повторить' });
/** Тот же ответ, что у API при сбое (apps/api/src/monitoring/error-alerts.filter.ts) */
const BROKEN = 'Сервер временно не отвечает. Попробуйте ещё раз.';
const failed = (page: Page, url: string | RegExp) => page.route(url, (r) => r.fulfill({ status: 500, json: { statusCode: 500, message: BROKEN } }));

test('адрес, которого нет, в админке и кабинете: 404 внутри раздела, меню на месте', async ({ page }) => {
  const missing = async (path: string, home: { name: string; href: string }, menu: string) => {
    const res = await page.goto(path);
    expect(res!.status(), path).toBe(404);
    await expect(page.getByRole('heading', { level: 1, name: 'Страница не найдена или недоступна для вашей роли' })).toBeVisible();
    await expect(page.getByRole('main').getByRole('link', { name: home.name })).toHaveAttribute('href', home.href);
    await expect(page.getByRole('link', { name: menu, exact: true }).first()).toBeVisible();
    await expect(page.getByRole('main')).toHaveCount(1);
    await expect(page.getByText('товар сняли с продажи')).toHaveCount(0);
  };
  await as(page, 'admin');
  for (const path of [`/admin/moderation/${NOBODY}`, `/admin/content/article/${NOBODY}`, `/admin/editorial/articles/${NOBODY}`, '/admin/net-takoy', '/admin/users/net/takoy']) await missing(path, { name: 'На главную админки', href: '/admin' }, 'Поставщики');
  await audit(page);
  await page.context().clearCookies();
  await as(page, 'supplier');
  for (const path of [`/supplier/products/${NOBODY}`, `/supplier/content/articles/${NOBODY}`, '/supplier/net-takoy']) await missing(path, { name: 'На главную кабинета', href: '/supplier' }, 'Товары');
  await audit(page);
  await page.setViewportSize(PHONE);
  await expectNoHorizontalScroll(page);
});

test('сессия кончилась, пока страница открыта: «Повторить» ведёт на вход', async ({ page }) => {
  await as(page, 'admin');
  await page.goto('/admin/users');
  await expect(page.getByText('demo.admin@example.ru').first()).toBeVisible();
  await page.context().clearCookies();
  await page.getByLabel('Поиск').fill('buyer');
  await expect(alert(page, 'Нужно войти')).toBeVisible();
  await again(page).click();
  await expect(page).toHaveURL(/\/login\?next=%2Fadmin%2Fusers$/);

  await as(page, 'supplier');
  await page.goto('/supplier/payouts');
  await expect(page.getByText('Комиссия платформы')).toBeVisible();
  await page.context().clearCookies();
  // Даты адрес страницы не меняют. Фильтр заказов меняет — там страница ушла бы на вход сама, раньше нажатия
  await page.getByLabel('По', { exact: true }).fill('2026-12-15');
  await expect(alert(page, 'Нужно войти')).toBeVisible();
  await again(page).click();
  await expect(page).toHaveURL(/\/supplier\/login$/);
});

test('нет записи, прав или неверный адрес: сообщение по-русски и без «Повторить»', async ({ page }) => {
  await as(page, 'admin');
  const refused = async (path: string, text: string) => {
    await page.goto(path);
    await expect(alert(page, text)).toBeVisible();
    await expect(again(page)).toHaveCount(0);
  };
  await refused('/admin/orders/999999', 'не найден');
  await refused(`/admin/suppliers/${NOBODY}`, 'Поставщик не найден');
  await refused('/admin/suppliers/abc', 'Поставщик не найден');
  await refused(`/admin/premium/${NOBODY}`, 'Не найдено');
  await refused(`/admin/stylist/${NOBODY}`, 'Не найдено');
  // Свойство __proto__ есть у любого объекта, а документа такого нет
  await refused('/admin/legal/__proto__', 'Не найдено');
  await expect(page.getByRole('heading', { level: 1, name: 'Документ' })).toBeVisible();
  await page.route('**/api/admin/orders?*', (r) => r.fulfill({ status: 403, json: { message: 'Этот раздел недоступен для вашей роли' } }));
  await refused('/admin/orders', 'Этот раздел недоступен для вашей роли');

  await page.context().clearCookies();
  await as(page, 'supplier');
  await refused(`/supplier/orders/${NOBODY}`, 'не найден');
  await refused('/supplier/orders/abc', 'Некорректный адрес или запрос');
});

test('выплаты: под новыми датами нет строк прежнего периода, повтор загружает новые, опоздавший ответ их не заменяет', async ({ page }) => {
  const row = (number: string, amountGoods: number) => ({ id: number, kind: 'sale', number, shipmentId: NOBODY, amountGoods, commission: amountGoods / 10, transferred: amountGoods * 0.9, createdAt: '2026-12-10T09:00:00Z', baseBp: 1000, method: 'split' });
  const answer = (...items: object[]) => ({ payoutStatus: 'active', accountId: 'demo', commissionBp: 1000, monthTransferred: 0, details: null, request: null, rejected: null, codeOn: true, items });
  let broken = false;
  await page.route('**/api/supplier/payouts?*', async (r) => {
    const to = new URL(r.request().url()).searchParams.get('to');
    if (to === '2026-12-14') await new Promise((done) => setTimeout(done, 1500));
    if (to === '2026-12-15' && broken) return r.fulfill({ status: 500, json: { statusCode: 500, message: BROKEN } });
    return r.fulfill({ json: answer(to === '2026-12-15' ? row('100015-1', 500_000) : to === '2026-12-14' ? row('100014-1', 400_000) : row('100012-1', 800_000)) });
  });
  await as(page, 'supplier');
  await page.goto('/supplier/payouts');
  await expect(page.getByRole('link', { name: '100012-1' })).toBeVisible();

  broken = true;
  await page.getByLabel('По', { exact: true }).fill('2026-12-15');
  await expect(alert(page, BROKEN)).toBeVisible();
  await expect(page.getByText('100012-1')).toHaveCount(0);
  await expect(page.getByText('Итого за период')).toHaveCount(0);
  await expect(page.getByText('За выбранный период перечислений нет.')).toHaveCount(0);
  await expect(page.getByText('Комиссия платформы')).toBeVisible();
  await audit(page);
  broken = false;
  await again(page).click();
  await expect(page.getByRole('link', { name: '100015-1' })).toBeVisible();
  await expect(alert(page, BROKEN)).toHaveCount(0);

  // Ответ на 14-е придёт позже, чем на 15-е
  await page.getByLabel('По', { exact: true }).fill('2026-12-14');
  await expect(page.getByText('100015-1')).toHaveCount(0);
  await page.getByLabel('По', { exact: true }).fill('2026-12-15');
  await expect(page.getByRole('link', { name: '100015-1' })).toBeVisible();
  await page.waitForResponse(/to=2026-12-14/);
  await expect(page.getByText('100014-1')).toHaveCount(0);
  await expect(page.getByRole('link', { name: '100015-1' })).toBeVisible();

  // Отказ при сохранении реквизитов — в окне, где его увидят
  await page.route('**/api/supplier/payouts/details', (r) => r.fulfill({ status: 500, json: { statusCode: 500, message: BROKEN } }));
  await page.getByRole('button', { name: 'Заполнить →' }).click();
  const dialog = page.getByRole('dialog', { name: 'Реквизиты получателя' });
  const fill = async () => {
    for (const [label, value] of [['Юрлицо', 'ООО «Тест»'], ['ИНН', '7707083893'], ['Расчётный счёт', '40702810900000000001'], ['БИК', '044525225'], ['Пароль', 'ne-vazhno'], ['Код из приложения', '123456']] as const) await dialog.getByLabel(label, { exact: true }).fill(value);
  };
  await fill();
  await dialog.getByRole('button', { name: 'Отправить на проверку' }).click();
  await expect(dialog.getByRole('alert').filter({ hasText: BROKEN })).toBeVisible();

  // Окно закрыли и сменили даты, не дождавшись ответа: об отказе сказано на самой странице, строки нового периода на месте
  const details = async (status: number) => {
    await page.unroute('**/api/supplier/payouts/details');
    let go = () => {};
    const held = new Promise<void>((done) => (go = done));
    await page.route('**/api/supplier/payouts/details', async (r) => {
      await held;
      return status === 200 ? r.fulfill({ json: answer(row('100012-1', 800_000)) }) : r.fulfill({ status, json: { statusCode: status, message: BROKEN } });
    });
    return () => {
      const answered = page.waitForResponse('**/api/supplier/payouts/details');
      go();
      return answered;
    };
  };
  // Код сервер мог уже принять, второй раз он не подойдёт: его вводят заново, остальное осталось в полях
  await expect(dialog.getByLabel('Код из приложения')).toHaveValue('');
  await expect(dialog.getByLabel('Расчётный счёт')).toHaveValue('40702810900000000001');
  await fill();
  const fail = await details(500);
  await dialog.getByRole('button', { name: 'Отправить на проверку' }).click();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(alert(page, BROKEN)).toHaveCount(0);
  await fail();
  await expect(alert(page, BROKEN)).toBeVisible();

  await page.getByRole('button', { name: 'Заполнить →' }).click();
  await expect(alert(page, BROKEN)).toHaveCount(0);
  await fill();
  const accept = await details(200);
  await dialog.getByRole('button', { name: 'Отправить на проверку' }).click();
  await page.keyboard.press('Escape');
  await page.getByLabel('По', { exact: true }).fill('2026-12-13');
  await page.getByLabel('По', { exact: true }).fill('2026-12-15');
  await expect(page.getByRole('link', { name: '100015-1' })).toBeVisible();
  await accept();
  // Ответ уже на экране — только тогда отсутствие ошибок что-то значит
  await expect(page.getByRole('link', { name: '100015-1' })).toBeVisible();
  await expect(page.getByText('Загружаем…')).toHaveCount(0);
  await expect(alert(page, BROKEN)).toHaveCount(0);
});

test('акции и отзывы в админке: при сбое нет ни «Новых заявок нет», ни нулей', async ({ page }) => {
  await as(page, 'admin');
  await failed(page, '**/api/admin/promotions');
  await page.goto('/admin/promotions');
  await expect(alert(page, BROKEN)).toBeVisible();
  await expect(page.getByText('Новых заявок нет.')).toHaveCount(0);
  await expect(page.getByText(/Заявки на модерации/)).toHaveCount(0);
  await page.unroute('**/api/admin/promotions');
  await again(page).click();
  await expect(page.getByRole('heading', { name: /^Заявки на модерации · \d+$/ })).toBeVisible();

  const reviews = /\/api\/admin\/reviews\?/;
  await failed(page, reviews);
  await page.goto('/admin/reviews');
  await expect(alert(page, BROKEN)).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Модерация отзывов', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Опубликованы', exact: true })).toBeVisible();
  await page.unroute(reviews);
  await again(page).click();
  const published = page.getByRole('button', { name: /^Опубликованы · [1-9]\d*$/ });
  await expect(published).toBeVisible();
  // Числа от вкладки не зависят: сбой следующей их не обнуляет
  await failed(page, reviews);
  await page.getByRole('button', { name: /^Отклонены/ }).click();
  await expect(alert(page, BROKEN)).toBeVisible();
  await expect(published).toBeVisible();
  await page.unroute(reviews);

  // Ответ прежней вкладки опоздал — под новой остаётся свой список
  let late = () => {};
  const held = new Promise<void>((go) => (late = go));
  await page.route(/\/api\/admin\/reviews\?status=(approved|pending)$/, async (route) => {
    if (route.request().url().endsWith('approved')) await held;
    return route.fulfill({ json: { counts: { pending: 0, approved: 1, rejected: 0 }, items: route.request().url().endsWith('approved') ? [{ id: NOBODY, product: { slug: 'x', title: 'Опоздавший' }, onSite: false, supplier: 'ООО', author: 'Анна', rating: 5, fit: 'large', text: 'Отзыв', photos: [], status: 'approved', rejectReason: null, reply: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }] : [] } });
  });
  await published.click();
  await page.getByRole('button', { name: /^В очереди/ }).click();
  await expect(page.getByText('Очередь пуста.')).toBeVisible();
  const answered = page.waitForResponse(/status=approved$/);
  late();
  await answered;
  await expect(page.getByText('Опоздавший')).toHaveCount(0);
  await expect(page.getByText('Очередь пуста.')).toBeVisible();
});

test('отзыв: вкладку сменили, пока он публиковался, — под ней свой список, а отказ в публикации виден', async ({ page }) => {
  const review = (title: string, status: string) => ({ id: NOBODY, product: { slug: 'x', title }, onSite: false, supplier: 'ООО', author: 'Анна', rating: 5, fit: 'large', text: 'Отзыв', photos: [], status, rejectReason: null, reply: null, updatedAt: '2026-12-10T09:00:00Z' });
  let asks: string[] = [];
  await page.route(/\/api\/admin\/reviews\?status=/, async (r) => {
    const status = new URL(r.request().url()).searchParams.get('status')!;
    asks.push(status);
    // Первый список открытой вкладки снят до публикации и приходит последним
    const before = status === 'approved' && asks.length === 1;
    if (before) await new Promise((done) => setTimeout(done, 700));
    return r.fulfill({ json: { counts: { pending: 1, approved: 1, rejected: 0 }, items: [review(status === 'pending' ? 'Из очереди' : before && answer.status === 200 ? 'До публикации' : 'Опубликованный', status)] } }).catch(() => undefined);
  });
  let answer = { status: 200, json: {} as object };
  let go = () => {};
  await page.route('**/api/admin/reviews/*/approve', async (r) => {
    await new Promise<void>((done) => (go = done));
    return r.fulfill(answer);
  });
  await as(page, 'admin');
  const publish = async () => {
    await page.goto('/admin/reviews');
    await expect(page.getByText('Из очереди')).toBeVisible();
    asks = [];
    const sent = page.waitForRequest('**/api/admin/reviews/*/approve');
    await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
    await sent;
    await page.getByRole('button', { name: /^Опубликованы/ }).click();
    await expect.poll(() => asks).toEqual(['approved']);
  };
  await publish();
  go();
  await expect(page.getByText('Опубликованный')).toBeVisible();
  await page.waitForTimeout(900);
  expect(asks).toEqual(['approved', 'approved']);
  await expect(page.getByText('Опубликованный')).toBeVisible();
  await expect(page.getByText(/^(Из очереди|До публикации)$/)).toHaveCount(0);

  answer = { status: 500, json: { statusCode: 500, message: BROKEN } };
  await publish();
  go();
  await expect(alert(page, BROKEN)).toBeVisible();
  await expect(page.getByText('Опубликованный')).toBeVisible();
  await expect(alert(page, BROKEN)).toBeVisible();
  await expect(again(page)).toHaveCount(0);
});

test('капсула: у снятой с витрины вещи фото и название без ссылки, у раскупленной ссылка остаётся', async ({ page }) => {
  await buyer(page);
  let changed: { slot: string; title: string }[] = [];
  await page.route(/\/api\/me\/capsule\?variant=/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const [gone, ended] = body.items.filter((i: { product: unknown }) => i.product);
    Object.assign(gone, { unavailable: true });
    gone.product.onSite = false;
    Object.assign(ended, { unavailable: true });
    changed = [gone, ended].map((i) => ({ slot: i.slot, title: i.product.title }));
    await route.fulfill({ response: res, json: body });
  });
  await page.goto('/capsule');
  await expect(page.getByText('Закончилось')).toHaveCount(2);
  const [gone, ended] = changed.map((i) => ({ ...i, card: page.locator(`main article[data-slot="${i.slot}"]`) }));
  await expect(gone!.card.getByText(gone!.title, { exact: true })).toBeVisible();
  await expect(gone!.card.getByRole('link')).toHaveCount(0);
  await expect(gone!.card.getByRole('button', { name: 'Подобрать замену' })).toBeVisible();
  await expect(ended!.card.getByRole('link')).toHaveCount(2);
  await page.setViewportSize(PHONE);
  await expectNoHorizontalScroll(page);
});

test('избранное: «Нет в наличии» читается', async ({ page }) => {
  const { items } = (await (await page.request.get('/api/catalog/products?perPage=1')).json()) as { items: { id: string }[] };
  await page.addInitScript((id) => localStorage.setItem('favorites-v1', JSON.stringify([id])), items[0]!.id);
  await page.route('**/api/catalog/favorites?*', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    for (const i of body.items) i.available = false;
    await route.fulfill({ response: res, json: body });
  });
  await page.goto('/account/favorites');
  await expect(page.getByText('Нет в наличии', { exact: true })).toBeVisible();
  await audit(page);
});
