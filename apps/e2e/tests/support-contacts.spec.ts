import type { APIRequestContext, Page } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, signIn, test } from './fixtures';

/**
 * Контакты поддержки. На стенде они не заданы — от них меняется высота подвала на эталонных снимках, — поэтому подменяем
 * ответ API в браузере: страница, пришедшая без контактов, спрашивает их сама.
 */
const EMAIL = 'help@shop.test';
const PRODUCT = 'kostyum-hirurg-1';
const SUPPLIER = 'demo.msk@example.ru';
const PHONE = { width: 360, height: 780 };

const withContacts = (page: Page, support: object | null = { email: EMAIL, phone: '+79991234567', hours: 'по будням с 10 до 19 мск' }) =>
  page.route('**/api/public-config', (r) => r.fulfill({ json: { metrikaId: null, support } }));
/** Ссылка «поддержку (адрес)» в тексте */
const link = (page: Page) => page.getByRole('link', { name: `поддержку (${EMAIL})` });
const mailto = (subject?: string) => `mailto:${EMAIL}${subject ? `?subject=${encodeURIComponent(subject)}` : ''}`;

async function post(ctx: APIRequestContext, page: Page, path: string, data: object = {}) {
  const r = await ctx.post(`/api${path}`, { data, headers: { Origin: new URL(page.url()).origin }, failOnStatusCode: false });
  expect(r.ok(), `${path}: ${r.status()} ${(await r.text()).slice(0, 200)}`).toBe(true);
  return r.json();
}

/** Неоплаченный заказ покупателя, который уже вошёл */
async function order(page: Page) {
  const product = await (await page.request.get(`/api/catalog/products/${PRODUCT}`)).json();
  const variant = product.variants.find((v: { inStock?: boolean; stock?: number }) => v.inStock ?? (v.stock ?? 0) > 0);
  const lines = [{ variantId: variant.id, qty: 1 }];
  const [{ supplierId }] = await post(page.request, page, '/checkout/quote', { lines, cityCode: 44 });
  return (await post(page.request, page, '/orders', {
    lines,
    recipient: { name: 'Анна Тестова', phone: '+7 999 123-45-67', email: 'anna@example.ru' },
    delivery: { [supplierId]: { type: 'courier', cityCode: 44, city: 'Москва', street: 'ул. Тверская, д. 1', flat: '10' } },
  })) as { number: string; confirmationUrl: string };
}

test.use({ viewport: PHONE });

test.beforeEach(async ({ request }) => {
  const { support } = await (await request.get('/api/public-config')).json();
  expect(support, 'на стенде заданы контакты поддержки: подменить их в браузере нельзя, очистите их в «Настройках платформы» и в .env').toBeNull();
});

test('подвал и 404: почта, телефон и часы; без контактов ничего пустого нет', async ({ page }) => {
  await withContacts(page);
  await page.goto('/takoy-stranicy-net');
  await expect(link(page)).toHaveAttribute('href', mailto());
  const footer = page.getByRole('contentinfo');
  await expect(footer.getByRole('link', { name: EMAIL })).toHaveAttribute('href', mailto());
  await expect(footer.getByRole('link', { name: 'Позвонить в поддержку: +7 999 123-45-67' })).toHaveAttribute('href', 'tel:+79991234567');
  await expect(footer.getByText('по будням с 10 до 19 мск')).toBeVisible();
  await expectNoHorizontalScroll(page);
  await audit(page);

  await page.unroute('**/api/public-config');
  await withContacts(page, null);
  const asked = page.waitForResponse('**/api/public-config');
  await page.reload();
  await asked;
  await expect(page.getByRole('heading', { name: 'Такой страницы нет' })).toBeVisible();
  await expect(page.getByText(/поддержк/i)).toHaveCount(0);
  await expect(page.locator('a[href^="mailto:"], a[href^="tel:"]')).toHaveCount(0);
});

test('заблокированный при входе видит, куда писать', async ({ page }) => {
  await withContacts(page);
  await page.route('**/api/auth/login', (r) => r.fulfill({ status: 403, json: { message: 'Аккаунт заблокирован. Напишите в поддержку.', code: 'blocked' } }));
  await page.goto('/login');
  await page.getByLabel('Email').fill('anna@example.ru');
  await page.getByLabel('Пароль', { exact: true }).fill('any-password-1');
  await page.getByRole('button', { name: 'Войти' }).click();
  const alert = page.getByRole('alert').filter({ hasText: 'Аккаунт заблокирован' });
  await expect(alert.getByRole('link')).toHaveAttribute('href', mailto());
  await expectNoHorizontalScroll(page);
  await audit(page);
});

test('заблокированный при новом пароле: контакт вместо новой ссылки', async ({ page }) => {
  await withContacts(page);
  await page.route('**/api/auth/reset-password', (r) => r.fulfill({ status: 403, json: { message: 'Аккаунт заблокирован. Напишите в поддержку.', code: 'blocked' } }));
  await page.goto('/reset-password?token=test-link-from-the-letter');
  await page.getByLabel('Новый пароль').fill('any-password-1');
  await page.getByLabel('Повторите пароль').fill('any-password-1');
  await page.getByRole('button', { name: 'Сохранить и войти' }).click();
  await expect(link(page)).toHaveAttribute('href', mailto());
  await expect(page.getByRole('link', { name: 'Запросить ссылку' })).toHaveCount(0);
});

test('заказ и оплата: номер заказа уже в теме письма', async ({ page }) => {
  await signIn(page);
  await withContacts(page);
  const { number, confirmationUrl } = await order(page);

  await page.goto(`/account/orders/${number}`);
  await expect(page.getByText('Вопрос по заказу?')).toBeVisible();
  await expect(link(page)).toHaveAttribute('href', mailto(`Заказ № ${number}`));
  await expectNoHorizontalScroll(page);
  await audit(page);

  await post(page.request, page, `/payments/test/${confirmationUrl.split('/pay/test/')[1]}`, { result: 'fail' });
  await page.goto(`/orders/${number}/result`);
  await expect(page.getByRole('heading', { name: /Оплата\s+не прошла/ })).toBeVisible();
  await expect(link(page)).toHaveAttribute('href', mailto(`Заказ № ${number}`));
  await audit(page);

  // Сбой сервера — не ошибка в поле: сам покупатель её не исправит
  await page.route(`**/api/orders/${number}`, (r) => r.fulfill({ status: 503, json: { message: 'Сервис временно недоступен.' } }));
  await page.reload();
  await expect(page.getByText('Сервис временно недоступен.')).toBeVisible();
  await expect(link(page)).toHaveAttribute('href', mailto(`Заказ № ${number}`));
});

test('кабинет поставщика: контакты в меню и в уведомлениях', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await withContacts(page);
  await page.goto('/supplier/login');
  await post(page.request, page, '/auth/login', { email: SUPPLIER, password: process.env.E2E_DEMO_PASSWORD });
  await page.goto('/supplier');
  await expect(page.getByRole('complementary').getByRole('link', { name: EMAIL })).toHaveAttribute('href', mailto());
  await audit(page);

  // На телефоне меню внизу скрыто — контакт остаётся в уведомлениях
  await page.setViewportSize(PHONE);
  await page.getByRole('button', { name: /^Уведомления/ }).click();
  await expect(page.getByRole('dialog', { name: 'Уведомления' }).getByRole('link', { name: `поддержку (${EMAIL})` })).toHaveAttribute('href', mailto());
  await expectNoHorizontalScroll(page);
  await audit(page);
});
