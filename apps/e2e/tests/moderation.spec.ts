import { randomInt } from 'node:crypto';
import type { APIRequestContext, Browser, BrowserContext, Page } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, test } from './fixtures';

/**
 * Модерация: фильтр по поставщику, решение пачкой, снятие с витрины с причиной — и что видит поставщик.
 * Товар создаёт сам тест. Побывавший на витрине удалить нельзя: он остаётся у демо-поставщика снятым.
 */
type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>;
const SUPPLIER_NAME = 'ООО «МедТекс» (демо)';
let admin: Cookies;
let supplier: Cookies;

async function login(browser: Browser, baseURL: string, email: string) {
  const ctx = await browser.newContext({ baseURL, extraHTTPHeaders: { 'X-Forwarded-For': `10.252.${randomInt(1, 255)}.${randomInt(1, 255)}` } });
  const res = await ctx.request.post('/api/auth/login', { data: { email, password: process.env.E2E_DEMO_PASSWORD } });
  expect(res.status(), `вход ${email}`).toBe(200);
  const cookies = await ctx.cookies();
  await ctx.close();
  return cookies;
}
test.beforeAll(async ({ browser, baseURL }) => {
  admin = await login(browser, baseURL!, 'demo.admin@example.ru');
  supplier = await login(browser, baseURL!, 'demo.msk@example.ru');
});

/** Сменить вход в том же окне */
async function become(page: Page, who: Cookies) {
  await page.context().clearCookies();
  await page.context().addCookies(who);
}

/** Картинка 800×800 из самого браузера: файлов с фото в репозитории тестов нет */
const photo = (page: Page, hue: number) =>
  page.evaluate(async (h) => {
    const c = document.createElement('canvas');
    c.width = c.height = 800;
    const g = c.getContext('2d')!;
    g.fillStyle = `hsl(${h} 40% 60%)`;
    g.fillRect(0, 0, 800, 800);
    const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/jpeg'));
    return [...new Uint8Array(await blob.arrayBuffer())];
  }, hue);

async function sent(request: APIRequestContext, page: Page, title: string, photos: number) {
  const headers = { Origin: new URL(page.url()).origin };
  const dict = (await (await request.get('/api/dictionaries')).json()) as { brands: { id: string }[]; categories: { id: string; slug: string }[]; colors: { id: string }[] };
  const res = await request.post('/api/supplier/products', {
    headers,
    data: {
      title, brandId: dict.brands[0].id, categoryId: dict.categories.find((c) => c.slug === 'kostyumy')!.id, gender: 'unisex', fabric: 'Хлопок', treatment: '', washing: '', description: 'Проверка модерации', specialtyIds: [], premium: false,
      variants: [{ sku: `E2E-${Date.now()}-${randomInt(1000)}`, size: 'M', heightRange: null, colorId: dict.colors[0].id, price: 4590, oldPrice: null, stock: 3, weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 50 }],
      media: { order: [], mainId: null },
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const { id, slug } = (await res.json()) as { id: string; slug: string };
  for (let i = 0; i < photos; i++) {
    const up = await request.post(`/api/supplier/products/${id}/media`, { headers, multipart: { file: { name: `${i}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(await photo(page, i * 90)) } } });
    expect(up.ok()).toBe(true);
  }
  return { id, slug };
}

test('поставщик отправляет пачкой, модератор публикует пачкой и снимает с причиной, поставщик видит её', async ({ page }) => {
  const mark = `e2e ${Date.now()}`;
  await become(page, supplier);
  await page.goto('/supplier/products');
  const ready = await sent(page.request, page, `Костюм ${mark}`, 3);
  await sent(page.request, page, `Халат ${mark}`, 1);

  // Поставщик: неполный черновик не уходит, и видно почему
  await page.getByRole('textbox', { name: 'Поиск' }).fill(mark);
  await page.getByRole('checkbox', { name: `Выбрать Костюм ${mark}` }).check();
  await page.getByRole('checkbox', { name: `Выбрать Халат ${mark}` }).check();
  await page.getByRole('button', { name: 'Отправить на модерацию (2)' }).click();
  const told = page.getByRole('status').filter({ hasText: 'Отправлено на модерацию: 1. Пропущено: 1.' });
  await expect(told).toContainText('нужно минимум 3 фото (сейчас 1)');
  await audit(page);

  // Модератор: один поставщик, всё на странице, одно решение
  await become(page, admin);
  await page.goto('/admin/moderation');
  await expect(page.getByRole('heading', { level: 1, name: /^Модерация · \d+/ })).toBeVisible();
  const option = page.getByRole('combobox', { name: 'Поставщик' }).getByRole('option', { name: SUPPLIER_NAME });
  await page.getByRole('combobox', { name: 'Поставщик' }).selectOption((await option.getAttribute('value'))!);
  await page.getByRole('searchbox').fill(mark);
  // Поиск уходит в адрес с задержкой, и новая выдача сбрасывает выбор — сначала дожидаемся её
  await page.waitForURL(/[?&]q=/);
  await expect(page.getByRole('checkbox', { name: /^Выбрать (?!все)/ })).toHaveCount(1);
  await expect(page.getByText('Хлопок')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Выбрать все на странице' }).check();
  await expect(page.getByText('Выбрано: 1')).toBeVisible();
  await audit(page);
  await page.getByRole('button', { name: 'Опубликовать' }).click();
  const confirm = page.getByRole('dialog', { name: 'Опубликовать: 1' });
  await audit(page);
  await confirm.getByRole('button', { name: 'Опубликовать' }).click();
  await expect(page.getByText('Опубликовано: 1.')).toBeVisible();
  expect((await page.request.get(`/api/catalog/products/${ready.slug}`)).status()).toBe(200);

  // Снять с витрины: без причины нельзя, частая причина — одним нажатием
  await page.getByRole('button', { name: /^На витрине/ }).click();
  await page.getByRole('checkbox', { name: `Выбрать Костюм ${mark}` }).check();
  await page.getByRole('button', { name: 'Снять с витрины' }).click();
  const why = page.getByRole('dialog', { name: 'Снять с витрины: 1' });
  await expect(why.getByText('Отправлений в работе: 0.')).toBeVisible();
  await expect(why.getByRole('button', { name: 'Снять с витрины' })).toBeDisabled();
  await why.getByRole('button', { name: 'Фото с водяными знаками' }).click();
  await expect(why.getByLabel('Причина — её увидит поставщик')).toHaveValue('Фото с водяными знаками');
  await audit(page);
  await why.getByRole('button', { name: 'Снять с витрины' }).click();
  await expect(page.getByText('Снято с витрины: 1.')).toBeVisible();
  expect((await page.request.get(`/api/catalog/products/${ready.slug}`)).status()).toBe(404);

  // Поставщик: в списке и в карточке — что случилось и за что
  await become(page, supplier);
  await page.goto(`/supplier/products?status=rejected&q=${encodeURIComponent(mark)}`);
  const row = page.getByRole('row').filter({ hasText: `Костюм ${mark}` });
  await expect(row).toContainText('Снят модератором');
  await expect(row).toContainText('Причина: Фото с водяными знаками');
  await page.goto(`/supplier/products/${ready.id}`);
  await expect(page.getByRole('alert').filter({ hasText: 'Модератор снял товар с витрины: Фото с водяными знаками' })).toBeVisible();
});

test('узкий экран 360 px: очередь, карточка и окно причины без прокрутки вбок; Escape возвращает фокус', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await become(page, admin);
  await page.goto('/admin/moderation?tab=live');
  const pick = page.getByRole('checkbox', { name: /^Выбрать (?!все)/ }).first();
  await pick.focus();
  await page.keyboard.press('Space');
  await expect(pick).toBeChecked();
  await expectNoHorizontalScroll(page);
  const open = page.getByRole('button', { name: 'Снять с витрины' });
  await open.click();
  await expect(page.getByRole('dialog', { name: 'Снять с витрины: 1' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();

  const card = page.locator('a[href^="/admin/moderation/"]').first();
  await page.goto((await card.getAttribute('href'))!);
  await expect(page.getByRole('heading', { level: 1, name: /^(Товар|Правки)/ })).toBeVisible();
  await expectNoHorizontalScroll(page);
  // Список открывается с теми же фильтрами
  await page.getByRole('link', { name: '← К очереди' }).click();
  await expect(page).toHaveURL(/\/admin\/moderation\?tab=live$/);

  await page.goto('/admin/content?status=published');
  await expect(page.getByRole('table')).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.goto((await page.locator('a[href^="/admin/content/"]').first().getAttribute('href'))!);
  await page.getByRole('button', { name: 'Снять с публикации' }).click();
  await expect(page.getByRole('dialog', { name: 'Снять с публикации' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await audit(page);
});
