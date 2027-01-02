import { randomInt } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, expectNoHorizontalScroll, test } from './fixtures';

/** Карточка товара открыта в двух вкладках: сохранение одной не убирает фото, загруженные в другой (правила объединения — в product-form.e2e.test.ts) */
test.beforeEach(async ({ page }) => {
  const res = await page.request.post('/api/auth/login', { data: { email: 'demo.msk@example.ru', password: process.env.E2E_DEMO_PASSWORD } });
  expect(res.status(), 'вход поставщика').toBe(200);
});

/** Картинка 800×800 из самого браузера: файлов с фото в репозитории тестов нет */
const photo = async (page: Page, hue: number) => {
  const bytes = await page.evaluate(async (h) => {
    const c = document.createElement('canvas');
    c.width = c.height = 800;
    const g = c.getContext('2d')!;
    g.fillStyle = `hsl(${h} 40% 60%)`;
    g.fillRect(0, 0, 800, 800);
    const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/jpeg'));
    return [...new Uint8Array(await blob.arrayBuffer())];
  }, hue);
  return { name: `${hue}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(bytes) };
};

test('поставщик: цена, сохранённая в одной вкладке, не убирает фото, загруженные в другой', async ({ page: a, context }) => {
  await a.goto('/supplier/products');
  const headers = { Origin: new URL(a.url()).origin };
  const dict = (await (await a.request.get('/api/dictionaries')).json()) as { brands: { id: string }[]; categories: { id: string; slug: string }[]; colors: { id: string }[] };
  const created = await a.request.post('/api/supplier/products', {
    headers,
    data: {
      title: `Костюм вкладки ${Date.now()}`, brandId: dict.brands[0].id, categoryId: dict.categories.find((c) => c.slug === 'kostyumy')!.id, gender: 'unisex', fabric: '', treatment: '', washing: '', description: 'Две вкладки', specialtyIds: [], premium: false,
      variants: [{ sku: `E2E-${Date.now()}-${randomInt(1000)}`, size: 'M', heightRange: null, colorId: dict.colors[0].id, price: 4590, oldPrice: null, stock: 3, weightG: 500, lengthMm: 300, widthMm: 250, heightMm: 50 }],
      media: { order: [], mainId: null },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const card = async () => (await (await a.request.get(`/api/supplier/products/${id}`)).json()) as { variants: { price: number; stock: number }[]; media: { id: string }[] };
  try {
    const first = await a.request.post(`/api/supplier/products/${id}/media`, { headers, multipart: { file: await photo(a, 0) } });
    expect(first.ok(), await first.text()).toBe(true);

    const b = await context.newPage();
    const photos = (page: Page, n: number) => expect(page.getByText(`Фото · ${n}`, { exact: true })).toBeVisible();
    for (const page of [a, b]) {
      await page.goto(`/supplier/products/${id}`);
      await photos(page, 1);
      // Раньше, чем страница оживёт, выбранные файлы никто не заметит
      await page.waitForLoadState('networkidle');
    }

    await b.locator('input[type=file][accept*="image/jpeg"]').setInputFiles([await photo(b, 120), await photo(b, 240)]);
    await photos(b, 3);
    await b.getByRole('button', { name: 'Сохранить черновик' }).click();
    await expect(b.getByText('Сохранено', { exact: true })).toBeVisible();
    const order = (await card()).media.map((m) => m.id);
    expect(order).toHaveLength(3);

    // В первой вкладке по-прежнему одно фото. Меняем в ней только цену и остаток
    await photos(a, 1);
    await a.getByRole('button', { name: 'M', exact: true }).click();
    const modal = a.getByRole('dialog');
    await modal.getByLabel(/^Цена/).fill('3990');
    await modal.getByLabel(/^Остаток/).fill('7');
    await modal.locator('button[type=submit]').click();
    await a.getByRole('button', { name: 'Сохранить черновик' }).click();
    await expect(a.getByText(/^Сохранено/)).toBeVisible();
    const saved = await card();
    expect(saved.media.map((m) => m.id)).toEqual(order);
    expect(saved.variants).toMatchObject([{ price: 3990, stock: 7 }]);
    await photos(a, 3);
    await expect(a.getByText('Сохранено. Пока карточка была открыта, её фото или видео изменились — проверьте список.')).toBeVisible();
    await expectNoHorizontalScroll(a);

    // Убранное в самой форме по-прежнему убирается, а лишних сообщений нет
    await a.getByRole('button', { name: 'Убрать фото' }).first().click();
    await photos(a, 2);
    await a.getByRole('button', { name: 'Сохранить черновик' }).click();
    await expect(a.getByText('Сохранено', { exact: true })).toBeVisible();
    expect((await card()).media.map((m) => m.id)).toEqual(order.slice(1));
  } finally {
    await a.request.delete(`/api/supplier/products/${id}`, { headers });
  }
});
