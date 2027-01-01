import type { APIRequestContext, Browser } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, test } from './fixtures';

const ADMIN = 'demo.admin@example.ru';
/** Товар демо-поставщика «МедТекс» */
const PRODUCT = 'kostyum-hirurg-1';
const PHONE = { width: 360, height: 780 };
const DESKTOP = { width: 1440, height: 1000 };

const send = (ctx: APIRequestContext, baseURL: string, method: 'POST' | 'PUT', path: string, data: object) => ctx.fetch(`/api${path}`, { method, data, headers: { Origin: baseURL }, failOnStatusCode: false });

const owner = async (browser: Browser, baseURL: string, viewport = DESKTOP) => {
  const ctx = await browser.newContext({ baseURL, viewport, extraHTTPHeaders: { 'X-Forwarded-For': `10.78.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` } });
  await ctx.addInitScript(() => localStorage.setItem('cookie-consent', 'essential'));
  const r = await send(ctx.request, baseURL, 'POST', '/auth/login', { email: ADMIN, password: process.env.E2E_DEMO_PASSWORD });
  expect(r.ok(), `вход: ${r.status()}`).toBe(true);
  return ctx;
};
const find = async (ctx: APIRequestContext, q: string) => {
  const { items } = await (await ctx.get(`/api/admin/suppliers?q=${encodeURIComponent(q)}`)).json();
  expect(items.length, `поставщик «${q}» не найден`).toBeGreaterThan(0);
  return items[0] as { id: string; legalName: string; commissionBp: number; vatCode: number; status: string };
};

test('владелец находит поставщика, меняет комиссию и видит это в карточке и истории', async ({ browser, baseURL }) => {
  const ctx = await owner(browser, baseURL!);
  const supplier = await find(ctx.request, 'Форма+');
  const page = await ctx.newPage();
  try {
    await page.goto('/admin/suppliers');
    await page.getByLabel('Поиск').fill('Форма+');
    await expect(page.getByRole('row')).toHaveCount(2);
    await audit(page);
    await page.getByRole('link', { name: supplier.legalName }).click();
    await expect(page.getByRole('heading', { level: 1, name: supplier.legalName })).toBeVisible();
    await audit(page);

    const next = supplier.commissionBp === 1250 ? '11,5' : '12,5';
    await page.getByRole('button', { name: 'Изменить условия' }).click();
    const dialog = page.getByRole('dialog', { name: 'Комиссия и НДС' });
    await dialog.getByLabel('Комиссия площадки, %').fill('31');
    await dialog.getByRole('button', { name: 'Сохранить' }).click();
    await expect(dialog.getByText('Комиссия — до 30%')).toBeVisible();
    await audit(page);
    // Ноль — только осознанно
    await dialog.getByLabel('Комиссия площадки, %').fill('0');
    await expect(dialog.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    await dialog.getByLabel('Комиссия площадки, %').fill(next);
    await dialog.getByRole('button', { name: 'Сохранить' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Условия сохранены')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Условия' })).toContainText(`${next}%`);
    await expect(page.getByRole('region', { name: 'История' })).toContainText(`→ ${next}%`);
  } finally {
    const now = await find(ctx.request, 'Форма+');
    await send(ctx.request, baseURL!, 'PUT', `/admin/suppliers/${now.id}/terms`, { commissionPct: supplier.commissionBp / 100, vatCode: now.vatCode, was: { commissionBp: now.commissionBp, vatCode: now.vatCode } });
    await ctx.close();
  }
});

test('приостановка из карточки: товар пропал с витрины, после возобновления вернулся', async ({ browser, baseURL }) => {
  const ctx = await owner(browser, baseURL!);
  const supplier = await find(ctx.request, 'МедТекс');
  const product = async () => (await ctx.request.get(`/api/catalog/products/${PRODUCT}`, { failOnStatusCode: false })).status();
  expect(await product()).toBe(200);
  const page = await ctx.newPage();
  try {
    await page.goto(`/admin/suppliers/${supplier.id}`);
    await page.getByRole('button', { name: 'Приостановить' }).click();
    const dialog = page.getByRole('dialog', { name: 'Приостановить продажи?' });
    await expect(dialog.getByText(/^На витрине: \d+/)).toBeVisible();
    await audit(page);
    await dialog.getByRole('button', { name: 'Приостановить' }).click();
    await expect(dialog.getByText('Укажите причину')).toBeVisible();
    await dialog.getByLabel('Причина').fill('Проверка стенда');
    await dialog.getByRole('button', { name: 'Приостановить' }).click();
    await expect(dialog).toBeHidden();
    const status = page.getByRole('region', { name: 'Статус' });
    await expect(status).toContainText('Приостановлен');
    await expect(status).toContainText('Причина: Проверка стенда');
    expect(await product()).toBe(404);

    await status.getByRole('button', { name: 'Возобновить продажи' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Возобновить продажи' }).click();
    await expect(status).toContainText('Работает');
    expect(await product()).toBe(200);
  } finally {
    const now = await find(ctx.request, 'МедТекс');
    if (now.status !== 'active') await send(ctx.request, baseURL!, 'POST', `/admin/suppliers/${now.id}/status`, { from: now.status, to: 'active' });
    await ctx.close();
  }
});

test('телефон 360 px и клавиатура: список, карточка и окна без горизонтальной прокрутки', async ({ browser, baseURL }) => {
  const ctx = await owner(browser, baseURL!, PHONE);
  const { id } = await find(ctx.request, 'МедТекс');
  const page = await ctx.newPage();
  await page.goto('/admin/suppliers');
  await expect(page.getByRole('link', { name: /МедТекс/ })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.goto(`/admin/suppliers/${id}`);
  await expect(page.getByRole('region', { name: 'Статус' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await audit(page);

  for (const [button, title] of [['Заблокировать', 'Заблокировать поставщика?'], ['Изменить условия', 'Комиссия и НДС'], ['Изменить', 'Реквизиты и контакты']] as const) {
    const open = page.getByRole('button', { name: button, exact: true });
    await open.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: title });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(':focus')).toHaveCount(1);
    await expectNoHorizontalScroll(page);
    await audit(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();
  }
  await ctx.close();
});

test('из карточки — к заказам поставщика, фильтр снимается', async ({ browser, baseURL }) => {
  const ctx = await owner(browser, baseURL!);
  const { id } = await find(ctx.request, 'МедТекс');
  const page = await ctx.newPage();
  await page.goto(`/admin/suppliers/${id}`);
  await page.getByRole('link', { name: 'Все заказы поставщика →' }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/orders\\?supplier=${id}`));
  const chip = page.getByRole('button', { name: /^Поставщик:/ });
  await expect(chip).toBeVisible();
  await chip.click();
  await expect(page).toHaveURL(/\/admin\/orders$/);
  await expect(chip).toBeHidden();
  await ctx.close();
});
