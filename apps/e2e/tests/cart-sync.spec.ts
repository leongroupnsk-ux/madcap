import type { Page } from '@playwright/test';
import { buyer, expect, newPassword, register, signIn, test, uniqueEmail } from './fixtures';

/** Корзина в нескольких вкладках, на двух устройствах и у двух людей за одним компьютером */

type Line = { variantId: string; qty: number; fromCapsule?: boolean };
const serverCart = async (page: Page) => (await (await page.request.get('/api/cart')).json()).lines as Line[];
const localCart = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('cart-v1') ?? '[]') as Line[]);
const products = async (page: Page) => (await (await page.request.get('/api/catalog/products')).json()).items as { slug: string }[];
const add = async (page: Page, slug: string) => {
  await page.goto(`/product/${slug}`);
  await page.getByRole('button', { name: 'Добавить в корзину' }).click();
  await expect(page.getByRole('link', { name: '✓ Добавлено в корзину' })).toBeVisible();
};

test('корзина на двух устройствах: правки одного не стирают добавленное на другом', async ({ page, browser, baseURL }) => {
  await buyer(page);
  const lines = () => serverCart(page);
  const items = await products(page);
  await page.goto('/catalog');

  // «Телефон» — тот же покупатель в другом браузере
  const phone = await (await browser.newContext({ baseURL, storageState: { cookies: await page.context().cookies(), origins: [] } })).newPage();
  await add(phone, items[0].slug);
  await expect.poll(async () => (await lines()).length).toBe(1);

  // Вкладка на компьютере открыта с тех пор, как корзина была пуста, и страницу не перезагружали
  await page.locator('main a[href^="/product/"]').nth(1).click();
  await expect(page).toHaveURL(/\/product\//);
  await page.getByRole('button', { name: 'Добавить в корзину' }).click();
  await expect.poll(async () => (await lines()).length).toBe(2);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cart-v1') ?? '[]').length)).toBe(2);

  // Капсула с одного устройства заменяет капсулу с другого, а не складывается с ней
  await page.goto('/capsule');
  await page.getByRole('button', { name: 'Добавить капсулу в корзину' }).click();
  await expect.poll(async () => (await lines()).filter((l) => l.fromCapsule).length).toBeGreaterThan(1);
  await phone.goto('/capsule?variant=2');
  await phone.getByRole('button', { name: 'Заменить капсулу в корзине' }).click();
  const second = ((await (await page.request.get('/api/me/capsule?variant=2')).json()).items as { variant: { id: string } | null }[]).flatMap((i) => i.variant?.id ?? []).sort();
  await expect.poll(async () => (await lines()).filter((l) => l.fromCapsule).map((l) => l.variantId).sort()).toEqual(second);
  await expect.poll(async () => (await lines()).filter((l) => !l.fromCapsule).length).toBe(2);

  // Убранное на телефоне с компьютера не возвращается
  await phone.request.put('/api/cart', { headers: { Origin: new URL(phone.url()).origin }, data: { lines: [] } });
  await page.goto('/checkout');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cart-v1'))).toBe('[]');
  await expect(page.getByText(/^Отправление 1/)).toHaveCount(0);
  await phone.context().close();
});

test('корзину поправили в другой вкладке на шаге оплаты: возвращаемся к доставке, а не показываем сбой', async ({ page, context }) => {
  await signIn(page);
  const [first, second] = await products(page);
  await add(page, first.slug);
  await expect.poll(async () => (await serverCart(page)).length).toBe(1);
  await page.goto('/checkout');
  await page.getByRole('button', { name: /^Пункт выдачи СДЭК · \d/ }).first().click();
  const shops = page.getByRole('dialog', { name: 'Пункты выдачи' });
  await shops.getByRole('listbox', { name: 'Пункты выдачи' }).getByRole('option').first().click();
  await shops.getByRole('button', { name: 'Привезти сюда' }).click();
  await page.getByLabel('Имя и фамилия').fill('Анна Тестова');
  await page.getByLabel('Телефон').fill('+7 999 123-45-67');
  await page.getByRole('button', { name: 'Оплатить', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Оплата' })).toBeVisible();

  const tab = await context.newPage();
  await add(tab, second.slug);
  await expect(page.getByText('Корзина изменилась — проверьте состав заказа и доставку.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Оформление заказа.' })).toBeVisible();
  await expect(page.getByText(/^Товары · 2$/)).toBeVisible();
  // Получатель и выбранный пункт остались
  await expect(page.getByLabel('Имя и фамилия')).toHaveValue('Анна Тестова');
  await expect(page.getByRole('button', { name: /^Пункт выдачи СДЭК доставка/ }).first()).toBeVisible();
  await tab.close();
});

test('состав корзины не загрузился: оформить заказ вслепую нельзя', async ({ page, context }) => {
  await signIn(page);
  const [first, second] = await products(page);
  await add(page, first.slug);
  await page.goto('/checkout');
  await expect(page.getByText(/^Отправление 1/)).toBeVisible();
  await page.route('**/api/cart/check', (route) => route.fulfill({ status: 502, body: '' }));
  const tab = await context.newPage();
  await add(tab, second.slug);
  await expect(page.getByText('Не удалось загрузить корзину. Обновите страницу.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Оплатить', exact: true })).toHaveCount(0);
  await tab.close();
});

test('за компьютером сменился человек: положенное гостем переходит к вошедшему, корзина прежнего — нет', async ({ page, context }) => {
  await signIn(page);
  const [first, second] = await products(page);
  await add(page, first.slug);
  await expect.poll(async () => (await serverCart(page)).length).toBe(1);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cart-unsent'))).toBeNull();
  const [old] = await localCart(page);
  // Сессия закончилась сама: выхода не было, и корзина осталась в браузере
  await context.clearCookies();
  await add(page, second.slug);
  await page.goto('/register?next=/cart');
  await register(page, uniqueEmail(), newPassword());
  await expect(page).toHaveURL((url) => url.pathname === '/cart');
  await expect.poll(async () => (await serverCart(page)).length).toBe(1);
  const lines = await localCart(page);
  expect(lines).toHaveLength(1);
  expect(lines[0].variantId).not.toBe(old.variantId);
});

test('сервер не принимает корзину: одна попытка на правку, а не бесконечные запросы; больше 99 штук не бывает', async ({ page }) => {
  await signIn(page);
  await add(page, (await products(page))[0].slug);
  await expect.poll(async () => (await serverCart(page)).length).toBe(1);
  // Сервер корзину уже сохранил, но браузер ещё разбирает ответ: правка в этот миг ушла бы дважды — с прошлой отправкой и своей
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cart-unsent'))).toBeNull();
  let puts = 0;
  let broken = true;
  await page.route('**/api/cart', (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    puts++;
    return broken ? route.fulfill({ status: 500, json: { message: 'Внутренняя ошибка' } }) : route.fallback();
  });
  await page.evaluate(() => {
    const lines = JSON.parse(localStorage.getItem('cart-v1')!);
    localStorage.setItem('cart-v1', JSON.stringify([{ ...lines[0], qty: 120 }]));
    localStorage.setItem('cart-unsent', 'правка');
    window.dispatchEvent(new Event('cart-change'));
  });
  await expect.poll(() => puts).toBe(1);
  await page.waitForTimeout(2500);
  expect(puts).toBe(1);
  broken = false;
  await page.reload();
  await expect.poll(async () => (await serverCart(page))[0].qty).toBe(99);
});
