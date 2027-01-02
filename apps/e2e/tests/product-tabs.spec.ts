import { randomInt } from 'node:crypto';
import type { BrowserContext, Page } from '@playwright/test';
import { expect, expectNoHorizontalScroll, test } from './fixtures';

/** Карточка товара открыта в двух вкладках: сохранение одной не отменяет сделанное в другой (правила объединения — в product-form.e2e.test.ts) */
type Card = { title: string; description: string; variants: { id: string; sku: string; price: number; stock: number; weightG: number }[]; media: { id: string }[] };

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

/** Черновик демо-поставщика и две вкладки с ним */
async function draft(a: Page, context: BrowserContext) {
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
  return {
    id, headers,
    card: async () => (await (await a.request.get(`/api/supplier/products/${id}`)).json()) as Card,
    open: async () => {
      const b = await context.newPage();
      for (const page of [a, b]) {
        await page.goto(`/supplier/products/${id}`);
        await expect(page.getByRole('heading', { name: 'Редактирование товара' })).toBeVisible();
        // Раньше, чем страница оживёт, введённое и выбранные файлы никто не заметит
        await page.waitForLoadState('networkidle');
      }
      return b;
    },
    remove: async () => void (await a.request.delete(`/api/supplier/products/${id}`, { headers })),
  };
}

/** Цена и остаток варианта размера M — в окне варианта, потом «Сохранить черновик» */
async function reprice(page: Page, price: string, stock: string) {
  await page.getByRole('button', { name: 'M', exact: true }).click();
  const modal = page.getByRole('dialog');
  await modal.getByLabel(/^Цена/).fill(price);
  await modal.getByLabel(/^Остаток/).fill(stock);
  await modal.locator('button[type=submit]').click();
  await page.getByRole('button', { name: 'Сохранить черновик' }).click();
  await expect(page.getByText(/^Сохранено/)).toBeVisible();
}

test('поставщик: цена, сохранённая в одной вкладке, не убирает фото, загруженные в другой', async ({ page: a, context }) => {
  const product = await draft(a, context);
  const { id, headers, card } = product;
  try {
    const first = await a.request.post(`/api/supplier/products/${id}/media`, { headers, multipart: { file: await photo(a, 0) } });
    expect(first.ok(), await first.text()).toBe(true);

    const b = await product.open();
    const photos = (page: Page, n: number) => expect(page.getByText(`Фото · ${n}`, { exact: true })).toBeVisible();

    await b.locator('input[type=file][accept*="image/jpeg"]').setInputFiles([await photo(b, 120), await photo(b, 240)]);
    await photos(b, 3);
    await b.getByRole('button', { name: 'Сохранить черновик' }).click();
    await expect(b.getByText('Сохранено', { exact: true })).toBeVisible();
    const order = (await card()).media.map((m) => m.id);
    expect(order).toHaveLength(3);

    // В первой вкладке по-прежнему одно фото. Меняем в ней только цену и остаток
    await photos(a, 1);
    await reprice(a, '3990', '7');
    const saved = await card();
    expect(saved.media.map((m) => m.id)).toEqual(order);
    expect(saved.variants).toMatchObject([{ price: 3990, stock: 7 }]);
    await photos(a, 3);
    await expect(a.getByText('Сохранено. Пока карточка была открыта, в ней поменялись: фото или видео. Проверьте, всё ли верно.')).toBeVisible();
    await expectNoHorizontalScroll(a);

    // Убранное в самой форме по-прежнему убирается, а лишних сообщений нет
    await a.getByRole('button', { name: 'Убрать фото' }).first().click();
    await photos(a, 2);
    await a.getByRole('button', { name: 'Сохранить черновик' }).click();
    await expect(a.getByText('Сохранено', { exact: true })).toBeVisible();
    expect((await card()).media.map((m) => m.id)).toEqual(order.slice(1));
  } finally {
    await product.remove();
  }
});

test('поставщик: цена, сохранённая в одной вкладке, не отменяет описание и вариант из другой', async ({ page: a, context }) => {
  const product = await draft(a, context);
  try {
    const b = await product.open();
    await b.getByLabel('Описание').fill('Описание из другой вкладки');
    await b.getByRole('button', { name: '+ Добавить вариант' }).click();
    const modal = b.getByRole('dialog');
    await modal.getByLabel('Размер', { exact: true }).fill('L');
    await modal.getByLabel('SKU').fill('E2E-TAB-L');
    await modal.getByLabel('Вес посылки, г').fill('700');
    await modal.locator('button[type=submit]').click();
    await b.getByRole('button', { name: 'Сохранить черновик' }).click();
    await expect(b.getByText('Сохранено', { exact: true })).toBeVisible();

    // В первой вкладке одновременно вводят название: сохраняется вместе с ценой, а чужое остаётся
    const title = `Костюм из первой вкладки ${Date.now()}`;
    await a.getByLabel('Название товара').fill(title);
    await reprice(a, '3990', '7');
    const check = async () => {
      const now = await product.card();
      expect(now).toMatchObject({ title, description: 'Описание из другой вкладки' });
      expect(now.variants.map((v) => [v.price, v.stock, v.weightG]).sort()).toEqual([[3990, 7, 700], [4590, 0, 700]].sort());
    };
    await check();
    await expect(a.getByText('Сохранено. Пока карточка была открыта, в ней поменялись: варианты, текст или свойства. Проверьте, всё ли верно.')).toBeVisible();
    await expect(a.getByLabel('Описание')).toHaveValue('Описание из другой вкладки');
    await expect(a.getByText('Варианты · 2', { exact: true })).toBeVisible();
    await expect(a.getByText('Вес и габариты для СДЭК: 700 г')).toBeVisible();
    await expectNoHorizontalScroll(a);

    // Форма уже показывает общее: следующее сохранение ничего не возвращает назад, и сообщать не о чем
    await a.getByRole('button', { name: 'Сохранить черновик' }).click();
    await expect(a.getByText('Сохранено', { exact: true })).toBeVisible();
    await check();
  } finally {
    await product.remove();
  }
});

test('поставщик: форма показывает то, что на сервере, — и пробел в конце текста, и пустой список вариантов не мешают', async ({ page: a, context }) => {
  const product = await draft(a, context);
  const save = (page: Page) => page.getByRole('button', { name: 'Сохранить черновик' }).click();
  const moved = (page: Page, what: string) => expect(page.getByText(`Сохранено. Пока карточка была открыта, в ней поменялись: ${what}. Проверьте, всё ли верно.`)).toBeVisible();
  try {
    for (const hue of [0, 120, 240]) expect((await a.request.post(`/api/supplier/products/${product.id}/media`, { headers: product.headers, multipart: { file: await photo(a, hue) } })).ok()).toBe(true);
    const b = await product.open();
    // Текст вставили из документа — с переводом строки в конце
    await a.getByLabel('Описание').fill('Текст первой вкладки\n');
    await save(a);
    await expect(a.getByText('Сохранено', { exact: true })).toBeVisible();
    await b.reload();
    await b.waitForLoadState('networkidle');
    await b.getByLabel('Описание').fill('Новый текст второй вкладки');
    await save(b);
    await expect(b.getByText('Сохранено', { exact: true })).toBeVisible();
    await a.getByLabel('Название товара').fill('Костюм вкладки 2');
    await save(a);
    await moved(a, 'текст или свойства');
    await expect(a.getByLabel('Описание')).toHaveValue('Новый текст второй вкладки');

    // Описание стёрли во второй вкладке, а из первой отправляют на модерацию: видно, чего не хватает и почему
    await b.reload();
    await b.waitForLoadState('networkidle');
    await b.getByLabel('Описание').fill('');
    await save(b);
    await expect(b.getByText('Сохранено', { exact: true })).toBeVisible();
    await a.getByRole('button', { name: 'Отправить на модерацию' }).click();
    await expect(a.getByRole('alert').filter({ hasText: 'добавьте описание. Пока карточка была открыта, в ней поменялись: текст или свойства' })).toBeVisible();
    await expect(a.getByLabel('Описание')).toHaveValue('');

    // Размер вписали вместе с ростом: никто, кроме этого человека, вариант не менял
    await a.getByRole('button', { name: 'M', exact: true }).click();
    const modal = a.getByRole('dialog');
    await modal.getByLabel('Размер', { exact: true }).fill('48/170-176');
    await modal.locator('button[type=submit]').click();
    await save(a);
    await expect(a.getByText('Сохранено', { exact: true })).toBeVisible();
    expect((await product.card()).variants).toMatchObject([{ size: 'L' }]);

    // Во второй вкладке убрали последний вариант
    const { media, ...card } = (await product.card()) as Card & Record<string, unknown>;
    const order = media.map((m) => m.id);
    const emptied = await a.request.put(`/api/supplier/products/${product.id}`, { headers: product.headers, data: { ...card, variants: [], media: { order, mainId: order[0] } } });
    expect(emptied.status(), await emptied.text()).toBe(200);
    await a.getByLabel('Название товара').fill('Костюм вкладки 3');
    await save(a);
    await moved(a, 'варианты');
    await expect(a.getByText('Варианты · 0', { exact: true })).toBeVisible();
    await save(a);
    await expect(a.getByText('Сохранено', { exact: true })).toBeVisible();
  } finally {
    await product.remove();
  }
});

test('поставщик: связь оборвалась между сохранением и отправкой — понятно, что сохранено и что поменялось из другой вкладки', async ({ page: a, context }) => {
  const product = await draft(a, context);
  try {
    for (const hue of [0, 120, 240]) expect((await a.request.post(`/api/supplier/products/${product.id}/media`, { headers: product.headers, multipart: { file: await photo(a, hue) } })).ok()).toBe(true);
    const b = await product.open();
    await b.getByLabel('Название товара').fill('Костюм из второй вкладки');
    await b.getByRole('button', { name: 'Сохранить черновик' }).click();
    await expect(b.getByText('Сохранено', { exact: true })).toBeVisible();

    await a.route(/\/submit$/, (r) => r.abort(), { times: 1 });
    const send = a.getByRole('button', { name: 'Отправить на модерацию' });
    await send.click();
    await expect(a.getByRole('alert').filter({ hasText: 'Сохранено, но связь с сервером оборвалась. Нажмите «Отправить на модерацию» ещё раз. Пока карточка была открыта, в ней поменялись: текст или свойства' })).toBeVisible();
    await expect(a.getByLabel('Название товара')).toHaveValue('Костюм из второй вкладки');
    await send.click();
    await expect(a.getByText('Отправлено на модерацию — обычно до 24 часов')).toBeVisible();
  } finally {
    await product.remove();
  }
});

test('поставщик: связь оборвалась, пока в сохранённую карточку загружали фото — выбранное ждёт в форме и сохраняется без копий', async ({ page: a, context }) => {
  const product = await draft(a, context);
  try {
    const b = await product.open();
    await b.close();
    // Первый снимок сервер записал, но ответа нет
    let sent = 0;
    await a.route(/\/api\/supplier\/products\/[0-9a-f-]{36}\/media$/, async (r) => {
      const res = await r.fetch();
      await (++sent === 1 ? r.abort() : r.fulfill({ response: res }));
    });
    await a.locator('input[type=file][accept*="image/jpeg"]').setInputFiles([await photo(a, 0), await photo(a, 120), await photo(a, 240)]);
    await expect(a.getByRole('alert').filter({ hasText: 'Нет связи с сервером. Выбранное осталось в форме и загрузится, когда вы нажмёте «Сохранить»' })).toBeVisible();
    await expect(a.getByText('Фото · 3', { exact: true })).toBeVisible();
    const [copy] = (await product.card()).media;
    expect([sent, (await product.card()).media.length]).toEqual([1, 1]);

    await a.getByRole('button', { name: 'Сохранить черновик' }).click();
    await expect(a.getByText('Сохранено', { exact: true })).toBeVisible();
    const { media } = await product.card();
    expect([sent, media.length, media[0].id]).toEqual([3, 3, copy.id]);
    await expect(a.getByText('Фото · 3', { exact: true })).toBeVisible();
  } finally {
    await product.remove();
  }
});
