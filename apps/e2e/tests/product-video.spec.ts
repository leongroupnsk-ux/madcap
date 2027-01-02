import { randomInt } from 'node:crypto';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, test } from './fixtures';

/**
 * Видео товара на экранах поставщика и модератора. Преобразует ролики и отвечает за их состояния API (его тесты — product-video.e2e.test.ts),
 * здесь его ответы о видео подменены: ждать, пока сервер преобразует или не сможет преобразовать настоящий ролик, долго.
 */
type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>;
let admin: Cookies;
let supplier: Cookies;

async function login(browser: Browser, baseURL: string, email: string) {
  const ctx = await browser.newContext({ baseURL, extraHTTPHeaders: { 'X-Forwarded-For': `10.250.${randomInt(1, 255)}.${randomInt(1, 255)}` } });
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

/** Черновик демо-поставщика */
async function draft(page: Page, title: string, photos: number) {
  await page.context().addCookies(supplier);
  await page.goto('/supplier/products');
  const headers = { Origin: new URL(page.url()).origin };
  const dict = (await (await page.request.get('/api/dictionaries')).json()) as { brands: { id: string }[]; categories: { id: string; slug: string }[]; colors: { id: string }[] };
  const res = await page.request.post('/api/supplier/products', {
    headers,
    data: {
      title, brandId: dict.brands[0].id, categoryId: dict.categories.find((c) => c.slug === 'kostyumy')!.id, gender: 'unisex', fabric: '', treatment: '', washing: '', description: 'Проверка видео', specialtyIds: [], premium: false,
      variants: [{ sku: `E2E-${Date.now()}-${randomInt(1000)}`, size: 'M', heightRange: null, colorId: dict.colors[0].id, price: 4590, oldPrice: null, stock: 3, weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 50 }],
      media: { order: [], mainId: null },
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  const { id } = (await res.json()) as { id: string };
  for (let i = 0; i < photos; i++) {
    const up = await page.request.post(`/api/supplier/products/${id}/media`, { headers, multipart: { file: { name: `${i}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(await photo(page, i * 90)) } } });
    expect(up.ok(), await up.text()).toBe(true);
  }
  return { id, headers, remove: async () => void (await page.request.delete(`/api/supplier/products/${id}`, { headers })) };
}

const video = (id: string, videoState: string) => ({ id, type: 'video', url: `/api/files/${id}.mp4`, thumbUrl: null, posterUrl: null, isMain: false, colorId: null, position: 200, approved: false, width: 64, height: 64, durationS: 4, videoState });
const clip = { name: 'ролик.mp4', mimeType: 'video/mp4', buffer: Buffer.from('ролик') };

test('поставщик: убранные из формы ролик и фото не возвращаются, когда он загружает другие', async ({ page }) => {
  const product = await draft(page, `Костюм видео ${Date.now()}`, 1);
  await page.goto(`/supplier/products/${product.id}`);
  const count = (what: string, n: number) => expect(page.getByText(`${what} · ${n}`, { exact: true })).toBeVisible();

  // Сервер помнит всё, что ему загрузили: убранное в форме уйдёт с него, только когда товар сохранят
  const stored: object[] = [];
  const card = async () => (await (await page.request.get(`/api/supplier/products/${product.id}`)).json()) as { media: object[] };
  await page.route(`**/api/supplier/products/${product.id}/media`, async (r) => {
    // Номер файлу даёт форма, сервер записывает под ним
    const id = r.request().postDataBuffer()?.toString('latin1').match(/name="id"\r\n\r\n([0-9a-f-]{36})/)?.[1];
    expect(id, 'форма прислала номер файла').toBeTruthy();
    stored.push(video(id!, stored.length ? 'processing' : 'failed'));
    const now = await card();
    await r.fulfill({ status: 201, json: { ...now, media: [...now.media, ...stored] } });
  });
  const pick = page.locator('input[type=file][accept*="video"]');
  await pick.setInputFiles(clip);
  await count('Видео', 1);
  await expect(page.getByText('Уберите его и загрузите другой файл.')).toBeVisible();
  await page.getByRole('button', { name: 'Убрать видео' }).click();
  await count('Видео', 0);
  await pick.setInputFiles(clip);
  await count('Видео', 1);
  await expect(page.getByText('Готовим видео, чтобы оно открывалось на любом телефоне.')).toBeVisible();
  await expect(page.getByText('Видео не удалось обработать')).toHaveCount(0);
  await page.setViewportSize({ width: 360, height: 800 });
  await expectNoHorizontalScroll(page);
  await audit(page);

  // С фото — то же, ответ настоящий
  await page.unroute(`**/api/supplier/products/${product.id}/media`);
  await count('Фото', 1);
  await page.getByRole('button', { name: 'Убрать фото' }).click();
  await count('Фото', 0);
  await page.locator('input[type=file][accept*="image/jpeg"]').setInputFiles({ name: '2.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(await photo(page, 200)) });
  await count('Фото', 1);
  await product.remove();
});

for (const [which, before] of [['новый', 'processing'], ['загруженный до появления проверки', null]] as const)
test(`модератор: ролик (${which}) приготовился, пока карточка открыта, — ссылка ведёт на новый файл, а не на удалённый`, async ({ page }) => {
  const title = `Костюм видео ${Date.now()}`;
  const product = await draft(page, title, 3);
  const sent = await page.request.post(`/api/supplier/products/${product.id}/submit`, { headers: product.headers, data: {} });
  expect(sent.ok(), await sent.text()).toBe(true);
  await page.context().clearCookies();
  await page.context().addCookies(admin);

  // Страницу собирает сервер, подменить можно её данные при переходе по ссылке: фото в них становятся роликами, до которых ещё не дошла очередь
  await page.route(new RegExp(`/admin/moderation/${product.id}\\?.*_rsc=`), async (r) => {
    const res = await r.fetch();
    await r.fulfill({ response: res, body: (await res.text()).replaceAll('"type":"photo"', '"type":"video"').replaceAll('"videoState":null', `"videoState":${JSON.stringify(before)}`) });
  });
  let ready = false;
  await page.route(`**/api/admin/moderation/products/${product.id}`, async (r) => {
    const res = await r.fetch();
    const now = (await res.json()) as { live: { media: object[] } };
    now.live.media = now.live.media.map((m) => ({ ...m, type: 'video', ...(ready ? { url: '/api/files/new.mp4', videoState: 'ready' } : { videoState: before }) }));
    await r.fulfill({ response: res, json: now });
  });
  await page.goto(`/admin/moderation?q=${encodeURIComponent(title)}`);
  // Раньше, чем страница оживёт, нажатие открыло бы карточку целиком, без подмены
  await page.waitForLoadState('networkidle');
  await page.getByRole('link', { name: title }).click();
  const tile = page.getByRole('link', { name: /▶ видео/ }).first();
  await expect(tile.getByText(/^▶/)).toHaveText(before ? '▶ видео, готовится' : '▶ видео');
  await expect(page.getByText('По нажатию откроется исходный файл')).toHaveCount(before ? 1 : 0);
  await audit(page);
  ready = true;
  await expect(tile).toHaveAttribute('href', '/api/files/new.mp4');
  await expect(tile).not.toContainText('готовится');
  await expect(page.getByText('По нажатию откроется исходный файл')).toHaveCount(0);

  await page.context().clearCookies();
  await page.context().addCookies(supplier);
  await product.remove();
});
