import type { Page } from '@playwright/test';
import { audit, expect, newPassword, register, signIn, test, uniqueEmail } from './fixtures';

/** Товар второго поставщика (демо: «МедТекс», Москва — кабинет demo.msk@example.ru) */
const MSK_PRODUCT = '/product/kostyum-hirurg-1';
const MSK_SUPPLIER = 'demo.msk@example.ru';

// Номер заказа из первого сценария нужен поставщику во втором — сценарии идут строго по порядку
test.describe.serial('Заказ гостя и подтверждение поставщиком', () => {
  let orderNumber = '';

  test('гость: каталог → фильтр → товар → корзина → регистрация → оформление → оплата → заказ в профиле', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    // Главная → каталог: «Каталог» в шапке открывает мегаменю, из него — «Весь каталог»
    await page.getByRole('banner').getByRole('link', { name: 'Каталог', exact: true }).click();
    await page.getByRole('navigation', { name: 'Каталог' }).getByRole('link', { name: 'Весь каталог' }).click();
    await expect(page).toHaveURL(/\/catalog$/);
    await expect(page.getByRole('heading', { level: 1, name: /Медицинская одежда/ })).toBeVisible();

    // Фильтр по бренду поставщика из Санкт-Петербурга («Форма+»)
    await page.getByRole('button', { name: /^Фильтры/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Фильтры' });
    await sheet.getByRole('button', { name: 'Форма+', exact: true }).click();
    await expect(sheet.getByRole('button', { name: 'Форма+', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await sheet.getByRole('button', { name: /^Показать \d+/ }).click();
    await expect(page).toHaveURL(/brand=/);
    await expect(page.getByRole('button', { name: /^Фильтры\s*1/ })).toBeVisible();

    // Товар → в корзину
    await page.locator('main a[href^="/product/"]').first().click();
    await expect(page).toHaveURL(/\/product\//);
    await page.getByRole('button', { name: 'Добавить в корзину' }).click();
    await expect(page.getByRole('link', { name: /Добавлено в корзину/ })).toBeVisible();

    // Второй товар — от другого поставщика, чтобы в заказе было два отправления
    await page.goto(MSK_PRODUCT);
    await page.getByRole('button', { name: 'Добавить в корзину' }).click();
    await expect(page.getByRole('link', { name: /Добавлено в корзину/ })).toBeVisible();

    await page.getByRole('link', { name: 'Корзина' }).first().click();
    await expect(page).toHaveURL(/\/cart$/);
    await expect(page.getByText(/Придёт 2 отправлениями/)).toBeVisible();
    await audit(page);

    // Оформление гостем → вход → «Создать аккаунт»
    await page.getByRole('link', { name: 'Перейти к оформлению' }).click();
    await expect(page).toHaveURL(/\/login\?next=%2Fcheckout|\/login\?next=\/checkout/);
    await page.getByRole('link', { name: 'Создать аккаунт' }).click();
    await expect(page).toHaveURL(/\/register/);
    const email = uniqueEmail();
    await register(page, email, newPassword());
    await expect(page).toHaveURL(/\/checkout$/);

    // Отправление 1 — пункт выдачи
    await expect(page.getByText(/^Отправление 1 ·/)).toBeVisible();
    await expect(page.getByText(/^Отправление 2 ·/)).toBeVisible();
    await page.getByRole('button', { name: /^Пункт выдачи СДЭК · \d/ }).first().click();
    const shops = page.getByRole('dialog', { name: 'Пункты выдачи' });
    await shops.getByRole('listbox', { name: 'Пункты выдачи' }).getByRole('option').first().click();
    await expect(shops.getByText(/Стоимость — \d/)).toBeVisible();
    await shops.getByRole('button', { name: 'Привезти сюда' }).click();
    await expect(shops).toBeHidden();
    await expect(page.getByRole('button', { name: /^Пункт выдачи СДЭК доставка/ })).toBeVisible();

    // Отправление 2 — курьер: новый адрес, затем «Привезти сюда»
    await page.getByRole('button', { name: /^Курьер СДЭК · \d/ }).last().click();
    const drawer = page.getByRole('dialog', { name: 'Адрес доставки' });
    await expect(drawer.getByLabel('Город')).toHaveValue('Москва');
    await drawer.getByLabel('Улица и дом').fill('ул. Тверская, д. 1');
    await drawer.getByLabel('Кв./офис').fill('10');
    await drawer.getByRole('button', { name: 'Сохранить' }).click();
    await expect(drawer.getByRole('radio', { checked: true })).toContainText('ул. Тверская, д. 1');
    await drawer.getByRole('button', { name: 'Привезти сюда' }).click();
    await expect(drawer).toBeHidden();
    await expect(page.getByRole('button', { name: /^Курьер СДЭК доставка/ })).toBeVisible();

    // Получатель
    await page.getByLabel('Имя и фамилия').fill('Анна Тестова');
    await page.getByLabel('Телефон').fill('+7 999 123-45-67');
    await expect(page.getByLabel('Email')).toHaveValue(email);
    await page.getByRole('button', { name: 'Оплатить', exact: true }).click();

    // Шаг «Оплата» → тестовая страница платёжки
    await expect(page.getByRole('heading', { name: 'Оплата' })).toBeVisible();
    await expect(page.getByText('2 отправления')).toBeVisible();
    await audit(page);
    await page.getByRole('button', { name: /^Перейти к оплате/ }).click();
    await expect(page).toHaveURL(/\/pay\/test\//);
    await page.getByRole('button', { name: /^Оплатить \d/ }).click();

    // «Заказ оформлен»
    await expect(page.getByRole('heading', { name: /Заказ\s+оформлен/ })).toBeVisible();
    await audit(page);
    const eyebrow = await page.getByText(/^Заказ № /).textContent();
    orderNumber = eyebrow!.replace('Заказ № ', '').trim();
    expect(orderNumber).not.toBe('');

    // Заказ в профиле
    await page.goto('/account');
    await expect(page.getByRole('link', { name: new RegExp(`№ ${orderNumber}`) })).toBeVisible();
  });

  test('поставщик: вход → заказы → подтверждение отправления из первого сценария', async ({ page }) => {
    test.skip(!orderNumber, 'Нет заказа из предыдущего сценария');
    const password = process.env.E2E_DEMO_PASSWORD;
    if (!password) throw new Error('Задайте E2E_DEMO_PASSWORD (pnpm e2e подставляет его сам)');

    await page.goto('/supplier/login');
    await page.getByLabel('Email').fill(MSK_SUPPLIER);
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Войти в кабинет' }).click();
    await expect(page).toHaveURL(/\/supplier$/);

    await page.goto('/supplier/orders');
    await expect(page.getByRole('heading', { name: 'Заказы', level: 1 })).toBeVisible();
    await page.getByLabel('Поиск по номеру или клиенту').fill(orderNumber);
    // У поставщика номер отправления — номер заказа с суффиксом
    const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: new RegExp(orderNumber) }) });
    await expect(row).toHaveCount(1);
    await expect(row.getByText('Новый · оплачен')).toBeVisible();
    await audit(page);
    await row.getByRole('button', { name: 'Подтвердить' }).click();
    // Подтверждённое отправление ждёт следующего шага — «Упаковано»
    await expect(row.getByText('Подтверждён')).toBeVisible();
    await expect(row.getByRole('button', { name: 'Упаковано' })).toBeVisible();
  });
});

test('сохранённый адрес больше не подходит: открывается его форма с причиной, после правки адрес выбирается', async ({ page }) => {
  await page.goto(MSK_PRODUCT);
  await page.getByRole('button', { name: 'Добавить в корзину' }).click();
  await expect(page.getByRole('link', { name: /Добавлено в корзину/ })).toBeVisible();
  await page.goto('/register?next=/checkout');
  await register(page, uniqueEmail(), newPassword());
  await expect(page).toHaveURL(/\/checkout$/);
  await page.getByRole('button', { name: /^Курьер СДЭК · \d/ }).click();
  const drawer = page.getByRole('dialog', { name: 'Адрес доставки' });
  await drawer.getByLabel('Улица и дом').fill('ул. Тверская, д. 1');
  // Раньше комментарий бывал до 500 символов: сервер отдаёт такой адрес
  await page.route('**/api/me/addresses', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), comment: 'Звонить за час. '.repeat(20) + 'Код калитки 1234' } });
  });
  await drawer.getByRole('button', { name: 'Сохранить' }).click();
  await expect(drawer.getByRole('radio', { checked: true })).toBeVisible();
  await page.unroute('**/api/me/addresses');
  await drawer.getByRole('button', { name: 'Привезти сюда' }).click();
  await expect(drawer.getByText('Комментарий — до 150 символов')).toBeVisible();
  await audit(page);
  await drawer.getByLabel('Комментарий курьеру').fill('Код калитки 1234');
  await drawer.getByRole('button', { name: 'Сохранить' }).click();
  await drawer.getByRole('button', { name: 'Привезти сюда' }).click();
  await expect(drawer).toBeHidden();
  await expect(page.getByRole('button', { name: /^Курьер СДЭК доставка/ })).toBeVisible();
});

/** Форма нового адреса курьеру у покупателя с одной вещью в корзине. saves — что ушло на сохранение */
async function courierForm(page: Page) {
  await signIn(page);
  await page.goto(MSK_PRODUCT);
  await page.getByRole('button', { name: 'Добавить в корзину' }).click();
  await expect(page.getByRole('link', { name: /Добавлено в корзину/ })).toBeVisible();
  await page.goto('/checkout');
  await page.getByRole('button', { name: /^Курьер СДЭК · \d/ }).click();
  const drawer = page.getByRole('dialog', { name: 'Адрес доставки' });
  const saves: { city: string; cityCode: number; street: string }[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/me/addresses')) saves.push(r.postDataJSON());
  });
  return { drawer, saves, city: drawer.getByLabel('Город', { exact: true }), street: drawer.getByLabel('Улица и дом'), save: drawer.getByRole('button', { name: 'Сохранить' }), refused: drawer.getByText('Выберите город из подсказок') };
}

test('адрес курьеру: город набрали, но не выбрали из подсказок — с прежним городом он не сохраняется', async ({ page }) => {
  const { drawer, saves, city, street, save, refused } = await courierForm(page);
  await expect(city).toHaveValue('Москва');
  await city.fill('Казань');
  await street.fill('ул. Баумана, д. 1');
  await save.click();
  await expect(refused).toBeVisible();
  await audit(page);
  expect(saves).toEqual([]);

  await drawer.getByRole('option', { name: /^Казань/ }).click();
  await expect(refused).toHaveCount(0);
  await save.click();
  await expect(drawer.getByRole('radio', { checked: true })).toContainText(/ул\. Баумана, д\. 1\s*Казань/);
  expect(saves).toMatchObject([{ city: 'Казань', cityCode: 424 }]);

  // Передумали и вернули прежнее название — выбирать тот же город заново не нужно
  await drawer.getByRole('button', { name: '+ Добавить новый адрес' }).click();
  const was = await city.inputValue();
  await city.fill('Сам');
  await city.fill(was);
  await street.fill('ул. Тверская, д. 2');
  await save.click();
  await expect(drawer.getByRole('radio', { checked: true })).toContainText(new RegExp(`ул\\. Тверская, д\\. 2\\s*${was}`));
});

test('пункты выдачи: набрали другой город, но не выбрали — пункты прежнего не предлагаются', async ({ page }) => {
  await signIn(page);
  await page.goto(MSK_PRODUCT);
  await page.getByRole('button', { name: 'Добавить в корзину' }).click();
  await expect(page.getByRole('link', { name: /Добавлено в корзину/ })).toBeVisible();
  await page.goto('/checkout');
  await page.getByRole('button', { name: /^Пункт выдачи СДЭК · \d/ }).click();
  const shops = page.getByRole('dialog', { name: 'Пункты выдачи' });
  const points = shops.getByRole('listbox', { name: 'Пункты выдачи' }).getByRole('option');
  await expect(points.first()).toBeVisible();
  // Открыт пункт в Москве — и он закрывается, как только город начали менять
  await points.first().click();
  await expect(shops.getByRole('button', { name: 'Привезти сюда' })).toBeVisible();
  await shops.getByRole('button', { name: /^Город: Москва/ }).click();
  await shops.getByLabel('Город', { exact: true }).fill('Казань');
  await expect(shops.getByText('Выберите город из подсказок')).toBeVisible();
  await expect(points).toHaveCount(0);
  await expect(shops.getByRole('button', { name: 'Привезти сюда' })).toHaveCount(0);
  await audit(page);

  const saved = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/me/addresses'));
  await shops.getByRole('option', { name: /^Казань/ }).click();
  await points.first().click();
  await shops.getByRole('button', { name: 'Привезти сюда' }).click();
  expect((await saved).postDataJSON()).toMatchObject({ type: 'pvz', city: 'Казань', cityCode: 424 });
});

test('адрес курьеру: подсказка улицы в другом городе меняет и город, а без кода СДЭК его просят выбрать', async ({ page }) => {
  const { addressSuggest } = (await (await page.request.get('/api/delivery/config')).json()) as { addressSuggest: boolean };
  test.skip(!addressSuggest, 'Подсказки улиц выключены: нет ключа DADATA_API_KEY');
  await page.route(/\/api\/delivery\/address-suggest\?/, (r) => {
    const coded = new URL(r.request().url()).searchParams.get('q') === 'Баумана';
    const name = coded ? 'ул Баумана, д 1' : 'ул Ленина, д 1';
    return r.fulfill({ json: [{ value: `г Казань, ${name}`, street: name, house: 'д 1', city: 'Казань', region: 'Респ Татарстан', postalCode: null, cityCode: coded ? 424 : null }] });
  });
  const { drawer, saves, city, street, save, refused } = await courierForm(page);
  const streets = drawer.getByRole('listbox', { name: 'Подсказки адреса' });
  await expect(city).toHaveValue('Москва');
  // Кода нет, а город уже выбран: это может быть посёлок, который DaData относит к большому городу. Выбранное не трогаем
  await street.fill('Ленина');
  await streets.getByRole('option', { name: /^ул Ленина/ }).click();
  await expect(city).toHaveValue('Москва');

  // Улицу набрали, подсказку не нажали и вернулись к городу: список улиц не открывается поверх списка городов
  await street.fill('Ленина');
  await expect(streets).toBeVisible();
  let asked = 0;
  page.on('request', (r) => void (asked += Number(r.url().includes('/api/delivery/address-suggest'))));
  await city.fill('Каз');
  await expect(drawer.getByRole('listbox', { name: 'Подходящие города' })).toBeVisible();
  await page.waitForTimeout(600);
  await expect(streets).toHaveCount(0);
  expect(asked).toBe(0);

  // Город набран, но не выбран: подсказка улицы его дописывает, а выбрать всё равно просим
  await street.fill('Ленина 1');
  await streets.getByRole('option', { name: /^ул Ленина/ }).click();
  await expect(city).toHaveValue('Казань');
  await save.click();
  await expect(refused).toBeVisible();
  expect(saves).toEqual([]);

  await street.fill('Баумана');
  await drawer.getByRole('option', { name: /^ул Баумана/ }).click();
  await expect(refused).toHaveCount(0);
  await save.click();
  await expect(drawer.getByRole('radio', { checked: true })).toContainText(/ул Баумана, д 1\s*Казань/);
  expect(saves).toMatchObject([{ city: 'Казань', cityCode: 424, street: 'ул Баумана, д 1' }]);
});
