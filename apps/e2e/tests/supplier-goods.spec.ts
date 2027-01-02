import { randomInt } from 'node:crypto';
import type { BrowserContext, Page } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, test } from './fixtures';

/**
 * Товары и импорт в кабинете поставщика: новый товар уходит на модерацию одним нажатием, незнакомые значения
 * файла сопоставляются на экране, неполный фид ждёт решения, отказ «нет в наличии» снимает вещь с продажи.
 */
let cookies: Awaited<ReturnType<BrowserContext['cookies']>>;

test.beforeAll(async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, extraHTTPHeaders: { 'X-Forwarded-For': `10.251.${randomInt(1, 255)}.${randomInt(1, 255)}` } });
  const res = await ctx.request.post('/api/auth/login', { data: { email: 'demo.msk@example.ru', password: process.env.E2E_DEMO_PASSWORD } });
  expect(res.status(), 'вход демо-поставщика').toBe(200);
  cookies = await ctx.cookies();
  await ctx.close();
});
test.beforeEach(async ({ context }) => context.addCookies(cookies));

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

test('новый товар: одно нажатие «Отправить на модерацию» — один товар в очереди, с фото и главным первым', async ({ page }) => {
  const title = `Костюм e2e ${Date.now()}`;
  await page.goto('/supplier/products/new');
  const send = page.getByRole('button', { name: 'Отправить на модерацию' });
  // Чего не хватает, видно сразу — и черновик при этом не создаётся
  await send.click();
  await expect(page.getByRole('alert').filter({ hasText: 'нужно минимум 3 фото (сейчас 0)' })).toBeVisible();

  await page.getByLabel('Название товара').fill(title);
  await page.getByRole('combobox', { name: /^Бренд/ }).selectOption({ index: 1 });
  await page.getByRole('combobox', { name: /^Категория/ }).selectOption({ label: 'Костюмы' });
  await page.getByLabel('Описание').fill('Проверка отправки на модерацию');
  await page.getByRole('button', { name: '+ Добавить вариант' }).click();
  const dialog = page.getByRole('dialog', { name: 'Добавить вариант' });
  await dialog.getByRole('combobox', { name: 'Размер' }).fill('48');
  await expect(dialog.getByText('На сайте: L · 170–176')).toBeVisible();
  await dialog.getByLabel('Цена, ₽', { exact: true }).fill('4590');
  await dialog.getByLabel('Остаток, шт').fill('3');
  await dialog.getByLabel('SKU').fill('E2E-48');
  await dialog.getByLabel('Размер посылки').fill('30×25×5');
  await dialog.getByLabel('Вес посылки').fill('500');
  await dialog.getByRole('button', { name: 'Сохранить' }).click();

  const files = await Promise.all([10, 130, 250].map(async (h, i) => ({ name: `${i + 1}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(await photo(page, h)) })));
  await page.locator('input[type=file][accept*="image/jpeg"]').setInputFiles(files);
  await expect(page.getByText('Фото загрузятся вместе с товаром')).toBeVisible();
  await expect(page.getByText('Главное', { exact: true })).toHaveCount(1);
  await audit(page);

  await send.dblclick();
  await expect(page).toHaveURL(/\/supplier\/products\/[0-9a-f-]{36}\?submitted=1/);
  await expect(page.getByText('Отправлено на модерацию — обычно до 24 часов')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Редактирование товара' })).toBeVisible();

  const list = (await (await page.request.get(`/api/supplier/products?q=${encodeURIComponent(title)}`)).json()) as { items: { id: string; moderationStatus: string }[] };
  expect(list.items.map((x) => x.moderationStatus)).toEqual(['pending']);
  const p = (await (await page.request.get(`/api/supplier/products/${list.items[0].id}`)).json()) as { media: { isMain: boolean }[]; variants: { size: string; supplierSize: string }[] };
  expect(p.media.map((m) => m.isMain)).toEqual([true, false, false]);
  expect(p.variants).toMatchObject([{ size: 'L', supplierSize: '48 / 170–176' }]);
  await page.request.delete(`/api/supplier/products/${list.items[0].id}`, { headers: { Origin: new URL(page.url()).origin } });
});

test('новый товар: пока фото загружаются, форма закрыта и видно, сколько осталось; ушли со страницы — назад не перебрасывает', async ({ page }) => {
  const title = `Халат e2e ${Date.now()}`;
  await page.goto('/supplier/products/new');
  await page.getByLabel('Название товара').fill(title);
  await page.getByRole('combobox', { name: /^Бренд/ }).selectOption({ index: 1 });
  await page.getByRole('combobox', { name: /^Категория/ }).selectOption({ label: 'Халаты' });
  await page.getByRole('button', { name: '+ Добавить вариант' }).click();
  const dialog = page.getByRole('dialog', { name: 'Добавить вариант' });
  await dialog.getByLabel('Цена, ₽', { exact: true }).fill('100');
  await dialog.getByLabel('SKU').fill('E2E-SLOW');
  await dialog.getByLabel('Размер посылки').fill('30×25×5');
  await dialog.getByLabel('Вес посылки').fill('500');
  await dialog.getByRole('button', { name: 'Сохранить' }).click();
  const files = await Promise.all([20, 200].map(async (h, i) => ({ name: `${i + 1}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(await photo(page, h)) })));
  await page.locator('input[type=file][accept*="image/jpeg"]').setInputFiles(files);

  let go = () => {};
  const gate = new Promise<void>((r) => (go = r));
  await page.route(/\/api\/supplier\/products\/[0-9a-f-]{36}\/media$/, async (r) => {
    await gate;
    await r.continue();
  });
  await page.getByRole('button', { name: 'Сохранить черновик' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Загружаем фото: 1 из 2' })).toBeVisible();
  // Ответ сервера заменит форму: правка, сделанная сейчас, пропала бы
  await page.getByText('Название товара').click({ force: true });
  await page.keyboard.type('потеряется');
  await expect(page.locator('[inert] input').first()).toHaveValue(title);
  await page.getByRole('link', { name: '← К товарам' }).click();
  await expect(page).toHaveURL(/\/supplier\/products$/);
  go();
  const saved = async () => ((await (await page.request.get(`/api/supplier/products?q=${encodeURIComponent(title)}`)).json()) as { items: { id: string }[] }).items;
  const [{ id }] = await saved();
  await expect.poll(async () => ((await (await page.request.get(`/api/supplier/products/${id}`)).json()) as { media: unknown[] }).media.length).toBe(2);
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/supplier\/products$/);
  expect(await saved()).toHaveLength(1);
  await page.request.delete(`/api/supplier/products/${id}`, { headers: { Origin: new URL(page.url()).origin } });
});

test('новый товар: файл не подошёл — понятно какой, а остальное сохранено', async ({ page }) => {
  const title = `Халат e2e битый ${Date.now()}`;
  await page.goto('/supplier/products/new');
  await page.getByLabel('Название товара').fill(title);
  await page.getByRole('combobox', { name: /^Бренд/ }).selectOption({ index: 1 });
  await page.getByRole('combobox', { name: /^Категория/ }).selectOption({ label: 'Халаты' });
  await page.getByRole('button', { name: '+ Добавить вариант' }).click();
  const dialog = page.getByRole('dialog', { name: 'Добавить вариант' });
  await dialog.getByLabel('Цена, ₽', { exact: true }).fill('100');
  await dialog.getByLabel('SKU').fill('E2E-BAD');
  await dialog.getByLabel('Размер посылки').fill('30×25×5');
  await dialog.getByLabel('Вес посылки').fill('500');
  await dialog.getByRole('button', { name: 'Сохранить' }).click();
  await page.locator('input[type=file][accept*="image/jpeg"]').setInputFiles([
    { name: 'спереди.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(await photo(page, 40)) },
    { name: 'сзади.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('это не картинка') },
  ]);
  await page.getByRole('button', { name: 'Сохранить черновик' }).click();
  await expect(page.getByRole('alert').filter({ hasText: '«сзади.jpg»' })).toContainText('Остальное сохранено');
  const { items } = (await (await page.request.get(`/api/supplier/products?q=${encodeURIComponent(title)}`)).json()) as { items: { id: string }[] };
  expect(items).toHaveLength(1);
  expect(((await (await page.request.get(`/api/supplier/products/${items[0].id}`)).json()) as { media: unknown[] }).media).toHaveLength(1);
  await page.request.delete(`/api/supplier/products/${items[0].id}`, { headers: { Origin: new URL(page.url()).origin } });
});

/** Новый товар с выбранными фото: всё заполнено, осталось сохранить */
async function newGown(page: Page, title: string, sku: string, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  await page.goto('/supplier/products/new');
  await page.getByLabel('Название товара').fill(title);
  await page.getByRole('combobox', { name: /^Бренд/ }).selectOption({ index: 1 });
  await page.getByRole('combobox', { name: /^Категория/ }).selectOption({ label: 'Халаты' });
  await page.getByRole('button', { name: '+ Добавить вариант' }).click();
  const dialog = page.getByRole('dialog', { name: 'Добавить вариант' });
  await dialog.getByLabel('Цена, ₽', { exact: true }).fill('100');
  await dialog.getByLabel('SKU').fill(sku);
  await dialog.getByLabel('Размер посылки').fill('30×25×5');
  await dialog.getByLabel('Вес посылки').fill('500');
  await dialog.getByRole('button', { name: 'Сохранить' }).click();
  await page.locator('input[type=file][accept*="image/jpeg"]').setInputFiles(files);
  return {
    id: async () => ((await (await page.request.get(`/api/supplier/products?q=${encodeURIComponent(title)}`)).json()) as { items: { id: string }[] }).items[0].id,
    media: async (id: string) => ((await (await page.request.get(`/api/supplier/products/${id}`)).json()) as { media: { id: string }[] }).media.map((m) => m.id),
  };
}
const jpg = async (page: Page, hue: number) => ({ name: `${hue}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from(await photo(page, hue)) });
const addPhoto = async (page: Page, hue: number) => page.locator('input[type=file][accept*="image/jpeg"]').setInputFiles([await jpg(page, hue)]);
const dropFirst = (page: Page) => page.getByRole('button', { name: 'Убрать фото' }).first().click();

// sent — сколько раз файлы отправляли на сервер, place — где в сохранённом списке снимок, на который не пришёл ответ
for (const { name, count, act, want } of [
  { name: 'после повтора копии нет', count: 3, act: async () => {}, want: { sent: 3, saved: 3, place: 0 } },
  { name: 'его убрали: он не возвращается и не встаёт вместо следующего', count: 3, act: dropFirst, want: { sent: 3, saved: 2, place: -1 } },
  { name: 'добавили ещё одно: копии нет', count: 3, act: (page: Page) => addPhoto(page, 300), want: { sent: 4, saved: 4, place: 0 } },
  { name: 'убрали и выбрали другое: прежнее не возвращается', count: 3, act: async (page: Page) => (await dropFirst(page), await addPhoto(page, 300)), want: { sent: 4, saved: 3, place: -1 } },
  { name: 'фото восемь, и порядок поменяли: лишнего отказа нет', count: 8, act: async (page: Page) => { const tile = page.locator('[draggable=true]'); await tile.nth(1).dragTo(tile.nth(0)); }, want: { sent: 8, saved: 8, place: 1 } },
])
  test(`новый товар: фото записалось, а ответ не дошёл — ${name}`, async ({ page }) => {
    await page.goto('/supplier/products/new');
    const files = [];
    for (let i = 0; i < count; i++) files.push(await jpg(page, 20 + i * 40));
    const gown = await newGown(page, `Халат e2e обрыв ${Date.now()}`, 'E2E-LOST', files);
    await expect(page.getByText(`Фото · ${count}`, { exact: true })).toBeVisible();

    // Первый снимок сервер записывает, но вместо ответа приходит 504
    let sent = 0;
    await page.route(/\/api\/supplier\/products\/[0-9a-f-]{36}\/media$/, async (r) => {
      const res = await r.fetch();
      await r.fulfill(++sent === 1 ? { status: 504, json: { statusCode: 504, message: 'Сервер не ответил вовремя' } } : { response: res });
    });
    const save = page.getByRole('button', { name: 'Сохранить черновик' });
    await save.click();
    await expect(page.getByRole('alert').filter({ hasText: 'Остальное сохранено — нажмите «Сохранить» ещё раз' })).toBeVisible();
    const id = await gown.id();
    const [copy] = await gown.media(id);

    await act(page);
    await expect(save).toBeEnabled();
    await save.click();
    await expect(page.getByText('Сохранено', { exact: true })).toBeVisible();
    const saved = await gown.media(id);
    expect({ sent, saved: saved.length, place: saved.indexOf(copy) }).toEqual(want);
    await page.request.delete(`/api/supplier/products/${id}`, { headers: { Origin: new URL(page.url()).origin } });
  });

test('новый товар: один файл не подошёл, а в карточку тем временем добавили фото из другого места — оно остаётся, и об этом сказано', async ({ page }) => {
  await page.goto('/supplier/products/new');
  const files = [await jpg(page, 20), { name: 'сзади.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('это не картинка') }, await jpg(page, 200)];
  const gown = await newGown(page, `Халат e2e двое ${Date.now()}`, 'E2E-TWO', files);
  const save = page.getByRole('button', { name: 'Сохранить черновик' });
  await save.click();
  await expect(page.getByRole('alert').filter({ hasText: '«сзади.jpg»' })).toBeVisible();
  const id = await gown.id();
  const headers = { Origin: new URL(page.url()).origin };
  const other = await page.request.post(`/api/supplier/products/${id}/media`, { headers, multipart: { file: await jpg(page, 300) } });
  expect(other.status(), await other.text()).toBe(201);
  const theirs = (await gown.media(id)).at(-1);

  await page.getByRole('button', { name: 'Убрать фото' }).nth(1).click();
  await save.click();
  await expect(page.getByText('Сохранено. Пока карточка была открыта, в ней поменялись: фото или видео. Проверьте, всё ли верно.')).toBeVisible();
  const saved = await gown.media(id);
  expect([saved.length, saved.includes(theirs!)]).toEqual([3, true]);
  await expect(page.getByText('Фото · 3', { exact: true })).toBeVisible();
  await page.request.delete(`/api/supplier/products/${id}`, { headers });
});

/** CSV русского Excel: windows-1251 и «;» */
const win1251 = (text: string) => {
  const map = new Map<string, number>();
  for (let i = 128; i < 256; i++) map.set(new TextDecoder('windows-1251').decode(Uint8Array.of(i)), i);
  return Buffer.from([...text].map((c) => (c.charCodeAt(0) < 128 ? c.charCodeAt(0) : (map.get(c) ?? 63))));
};

test('импорт: прайс из Excel, незнакомые цвет и размер сопоставляются на экране, отчёт по всем строкам, запись до конца; 360 px', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/supplier/import');
  const stamp = Date.now();
  const [color, size, model] = [`Снег e2e ${stamp}`, `на крупных ${stamp}`, `E2E-${stamp}`];
  const head = 'Артикул модели;Название;Бренд;Категория;SKU;Размер;Рост;Цвет;Цена;Остаток';
  const row = (n: number, ruSize: string, hue: string, price = '4 590,00') => `${model};Халат «Ёлочка»;Форма;Халаты;${model}-${n};${ruSize};170-176;${hue};${price};3`;
  const csv = [head, row(1, '48', 'Белый'), row(2, '50', color), row(3, '52', 'Белый', 'по запросу'), row(4, size, 'Белый')].join('\r\n');
  await page.locator('input[type=file]').setInputFiles({ name: 'Прайс.csv', mimeType: 'text/csv', buffer: win1251(csv) });

  await expect(page.getByRole('heading', { name: 'Импорт · Прайс.csv' })).toBeVisible();
  const match = page.getByRole('region', { name: 'Покажите, что есть что · 2' });
  await expect(match).toBeVisible();
  await expect(page.getByText(`цвета «${color}» нет в справочнике`)).toBeVisible();
  await audit(page);
  await expectNoHorizontalScroll(page);

  // Дальше — с клавиатуры
  const select = match.getByRole('combobox', { name: `Цвет «${color}»: значение на сайте` });
  const save = match.getByRole('button', { name: 'Сохранить и проверить снова' });
  await expect(save).toBeDisabled();
  await select.focus();
  await select.selectOption({ label: 'Белый' });
  const own = match.getByRole('combobox', { name: `Размер «${size}»: значение на сайте` });
  await own.fill('большой');
  await expect(own).toHaveAccessibleDescription(/Подойдут L, 48/);
  await own.fill('56');
  await expect(own).toHaveAccessibleDescription('На сайте: 4XL');
  await own.focus();
  await page.keyboard.press('Tab');
  await expect(save).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(match).toBeHidden();
  await expect(page.getByRole('button', { name: 'Применить 3 строки' })).toBeVisible();

  const report = await page.request.get((await page.getByRole('link', { name: 'Отчёт по всем строкам' }).getAttribute('href'))!);
  const lines = (await report.text()).split('\r\n');
  expect(lines).toHaveLength(5);
  expect(lines[1]).toContain('Халат «Ёлочка»');

  // Запись идёт в фоне: экран сам дожидается итога
  await page.getByRole('button', { name: 'Применить 3 строки' }).click();
  await expect(page.getByRole('region', { name: 'Импорт · Прайс.csv' }).getByText('Применён', { exact: true })).toBeVisible({ timeout: 20_000 });
  const made = (await (await page.request.get(`/api/supplier/products?q=${encodeURIComponent('Халат «Ёлочка»')}`)).json()) as { items: { id: string }[] };
  const cards = await Promise.all(made.items.map(async (x) => (await (await page.request.get(`/api/supplier/products/${x.id}`)).json()) as { id: string; externalId: string; variants: { size: string }[] }));
  const card = cards.find((x) => x.externalId === model)!;
  expect(card.variants.map((v) => v.size).sort()).toEqual(['4XL', 'L', 'XL']);
  await page.request.delete(`/api/supplier/products/${card.id}`, { headers: { Origin: new URL(page.url()).origin } });

  // Соответствия запомнены; убираем за собой
  await page.getByText(/^Ваши соответствия справочнику/).click();
  await audit(page);
  await expectNoHorizontalScroll(page);
  for (const x of [`Цвет «${color}»`, `Размер «${size}»`]) {
    await page.getByRole('button', { name: `Убрать соответствие: ${x}` }).click();
    await expect(page.getByRole('button', { name: `Убрать соответствие: ${x}` })).toBeHidden();
  }
});

test('импорт: неполный фид — на паузе, видно почему и что делать', async ({ page }) => {
  await page.goto('/supplier/import');
  const row = page.getByRole('table').getByRole('button').first();
  await expect(row).toBeVisible();
  const job = {
    id: '00000000-0000-4000-8000-000000000001', source: 'yml', fileName: 'YML-фид', status: 'checked', totalRows: 5, newProducts: 0, updates: 5, errorRows: 1, warningRows: 2, skippedRows: 1, photoErrors: 0,
    failReason: null, holdKind: 'missing', holdReason: 'В фиде нет 395 из 400 вещей, которые сейчас в наличии. Похоже, он выгрузился не целиком.', createdAt: new Date().toISOString(), checkedAt: null, appliedAt: null, errors: [], unknown: [],
    summary: [{ level: 'error', field: 'price', label: 'Цена', message: 'цена не указана', count: 1, rows: [4] }, { level: 'warning', field: 'color', label: 'Цвет', message: 'цвет «индиго» показываем как «Тёмно-синий»', count: 2, rows: [1, 2] }],
  };
  await page.route(/\/api\/supplier\/import\/[0-9a-f-]{36}$/, (r) => r.fulfill({ json: job }));
  await row.click();
  await expect(page.getByText('Фид неполный — товары не изменились')).toBeVisible();
  await expect(page.getByText('В фиде нет 395 из 400 вещей')).toBeVisible();
  await expect(page.getByRole('heading', { name: /^Синхронизация фида/ })).toBeFocused();
  // Применить такой фид обычной кнопкой нельзя
  await expect(page.getByRole('button', { name: /^Применить \d/ })).toHaveCount(0);
  await audit(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await expectNoHorizontalScroll(page);

  // Другая причина паузы — другие слова: фид полный, но под прежними SKU новые товары
  Object.assign(job, { holdKind: 'replaced', holdReason: 'Под прежними SKU в фиде теперь другие товары: «Халат «Анна»» → «Костюм «Борис»».' });
  await row.click();
  await expect(page.getByText('Фид на паузе — товары не изменились')).toBeVisible();
  await expect(page.getByText(/задайте им в выгрузке новые SKU/)).toBeVisible();
  await expect(page.getByText('Фид неполный — товары не изменились')).toHaveCount(0);
  await expectNoHorizontalScroll(page);
});

test('заказ: отказ «нет в наличии» — с выбором вещей, которых нет', async ({ page }) => {
  const id = '00000000-0000-4000-8000-000000000002';
  const item = (n: number, size: string) => ({ id: `00000000-0000-4000-8000-00000000001${n}`, sku: `S-${n}`, title: 'Халат «Классика»', size, heightRange: null, color: 'Белый', price: 459000, qty: 1, returnedQty: 0, image: null });
  const order = {
    id, number: '100500-1', status: 'new', createdAt: new Date().toISOString(), paidAt: new Date().toISOString(), overdue: false, goodsTotal: 918000, commission: 91800, commissionBp: 1000, deliveryType: 'pvz', address: 'Москва', deliveryPrice: 0,
    eta: null, trackNo: null, hasWaybill: false, rejectReason: null, customer: { name: 'Анна', phone: null, email: null }, items: [item(1, 'M'), item(2, 'L')], events: [], returns: [],
  };
  let sent: unknown;
  await page.route(`**/api/supplier/orders/${id}`, (r) => r.fulfill({ json: order }));
  await page.route(`**/api/supplier/orders/${id}/reject`, (r) => {
    sent = r.request().postDataJSON();
    return r.fulfill({ json: { ...order, status: 'rejected', rejectReason: 'Нет в наличии: Халат «Классика», L' } });
  });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`/supplier/orders/${id}`);
  await page.getByRole('button', { name: 'Отклонить' }).click();
  const dialog = page.getByRole('dialog', { name: 'Отклонить заказ' });
  const confirm = dialog.getByRole('button', { name: 'Отклонить и вернуть деньги' });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /Халат «Классика» · L/ }).check();
  await audit(page);
  await expectNoHorizontalScroll(page);
  // Другая причина — нужен текст, вещи остаются в продаже
  await dialog.getByRole('radio', { name: 'Другая причина' }).check();
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByText('Все вещи из заказа вернутся в продажу.')).toBeVisible();
  await dialog.getByRole('radio', { name: 'Нет в наличии' }).check();
  await confirm.click();
  await expect(page.getByText('Вы отклонили заказ: Нет в наличии: Халат «Классика», L')).toBeVisible();
  expect(sent).toEqual({ outOfStock: [order.items[1].id] });
});
