import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, newPassword, test, uniqueEmail } from './fixtures';

/** Товар демо-поставщика «МедТекс» (кабинет demo.msk@example.ru) */
const PRODUCT = 'kostyum-hirurg-1';
const SUPPLIER = 'demo.msk@example.ru';
const ADMIN = 'demo.admin@example.ru';
const PHONE = { width: 360, height: 780 };

/** Запрос как со страницы сайта; ошибка роняет тест с ответом сервера */
async function post(ctx: APIRequestContext, baseURL: string, path: string, data: object = {}) {
  const r = await ctx.post(`/api${path}`, { data, headers: { Origin: baseURL }, failOnStatusCode: false });
  expect(r.ok(), `${path}: ${r.status()} ${(await r.text()).slice(0, 200)}`).toBe(true);
  return r.json();
}

/** Окно целиком на экране: внутри карточки с filter или transform оно прилипает к ней и уходит под шапку */
async function expectDialogOnScreen(page: Page, name: string) {
  const dialog = page.getByRole('dialog', { name });
  await expect(dialog).toBeVisible();
  const box = (await dialog.boundingBox())!;
  const size = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(size.width);
  expect(box.y).toBeGreaterThanOrEqual(0);
  // Под заголовком окна ничего постороннего: шапка сайта его не перекрывает
  const covered = await dialog.getByRole('button', { name: 'Закрыть' }).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  });
  expect(covered, `окно «${name}» перекрыто`).toBe(false);
  return dialog;
}

const signedIn = async (browser: Browser, baseURL: string, auth: string, data: object, viewport = PHONE) => {
  const ctx = await browser.newContext({ baseURL, viewport, extraHTTPHeaders: { 'X-Forwarded-For': `10.77.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` } });
  await ctx.addInitScript(() => localStorage.setItem('cookie-consent', 'essential'));
  await post(ctx.request, baseURL, auth, data);
  return ctx;
};

test('возврат на телефоне: заявка с клавиатуры → адрес от поставщика → отправлена → получена → деньги', async ({ browser, baseURL }) => {
  const email = uniqueEmail();
  const password = newPassword();
  const buyer = await signedIn(browser, baseURL!, '/auth/register', { email, password, passwordRepeat: password, acceptTerms: true });
  const seller = await signedIn(browser, baseURL!, '/auth/login', { email: SUPPLIER, password: process.env.E2E_DEMO_PASSWORD });
  const support = await signedIn(browser, baseURL!, '/auth/login', { email: ADMIN, password: process.env.E2E_DEMO_PASSWORD });

  // Заказ и доставка — через API: оформление проверяет order.spec
  const product = await (await buyer.request.get(`/api/catalog/products/${PRODUCT}`)).json();
  const variant = product.variants.find((v: { inStock?: boolean; stock?: number }) => v.inStock ?? (v.stock ?? 0) > 0);
  const lines = [{ variantId: variant.id, qty: 1 }];
  const [{ supplierId }] = await post(buyer.request, baseURL!, '/checkout/quote', { lines, cityCode: 44 });
  const { number, confirmationUrl } = await post(buyer.request, baseURL!, '/orders', {
    lines,
    recipient: { name: 'Анна Тестова', phone: '+7 999 123-45-67', email },
    delivery: { [supplierId]: { type: 'courier', cityCode: 44, city: 'Москва', street: 'ул. Тверская, д. 1', flat: '10', entrance: '2', floor: '5', intercom: '45К', comment: 'Позвоните за час' } },
  });
  await post(buyer.request, baseURL!, `/payments/test/${confirmationUrl.split('/pay/test/')[1]}`, { result: 'card' });
  const { items } = await (await seller.request.get(`/api/supplier/orders?q=${number}`)).json();
  const id = items[0].id as string;
  for (const step of ['confirm', 'pack', 'waybill']) await post(seller.request, baseURL!, `/supplier/orders/${id}/${step}`);

  const shop = await seller.newPage();
  await shop.goto(`/supplier/orders/${id}`);
  await expect(shop.getByText(/Сдайте посылку в СДЭК до/)).toBeVisible();
  await expect(shop.getByText(/подъезд 2, этаж 5, домофон 45К/)).toBeVisible();
  await expect(shop.getByText('Комментарий курьеру: Позвоните за час')).toBeVisible();
  await expectNoHorizontalScroll(shop);
  await audit(shop);

  // Тестовый СДЭК с каждым опросом продвигает посылку на шаг, а опрашивают его по вебхуку
  const status = async () => (await (await seller.request.get(`/api/supplier/orders/${id}`)).json()).status as string;
  const uuid = (await (await support.request.get(`/api/admin/orders/${number}`)).json()).shipments[0].cdekUuid as string;
  for (let i = 0; i < 8 && (await status()) !== 'delivered'; i++) await post(buyer.request, baseURL!, '/delivery/cdek-webhook', { type: 'ORDER_STATUS', uuid, attributes: { code: 'TEST' } });
  expect(await status()).toBe('delivered');

  // Покупатель: заявка только с клавиатуры
  const page = await buyer.newPage();
  await page.goto(`/account/orders/${number}`);
  await page.getByRole('button', { name: /Оформить возврат/ }).press('Enter');
  const form = await expectDialogOnScreen(page, 'Оформить возврат');
  await form.getByRole('radio', { name: 'Брак' }).press('Space');
  await expect(form.getByText(/Дорогу обратно оплачивает поставщик/)).toBeVisible();
  await form.getByLabel('Опишите, что не так').fill('Разошёлся шов на рукаве');
  await audit(page);
  await form.getByRole('button', { name: 'Отправить заявку' }).press('Enter');
  await expect(form).toBeHidden();
  const card = page.getByRole('region', { name: /^Возврат, / });
  await expect(card.getByText('Ждёт ответа поставщика')).toBeVisible();
  await card.getByRole('button', { name: 'Отменить возврат' }).click();
  await (await expectDialogOnScreen(page, 'Отменить возврат?')).getByRole('button', { name: 'Не отменять' }).click();
  await expectNoHorizontalScroll(page);
  await audit(page);

  // Поставщик: адрес и способ
  await shop.reload();
  await shop.getByRole('button', { name: 'Принять возврат' }).click();
  const approve = await expectDialogOnScreen(shop, 'Как вернуть вещь');
  await approve.getByLabel('Куда отправить').fill('Москва, Складочная 1с5, ООО «МедТекс»');
  await audit(shop);
  await approve.getByRole('button', { name: 'Согласовать возврат' }).click();
  await expect(approve).toBeHidden();

  // Покупатель видит адрес и сообщает трек-номер
  await page.reload();
  await expect(card.getByText(/Складочная 1с5/)).toBeVisible();
  await card.getByRole('button', { name: 'Вещь отправлена' }).click();
  const sent = await expectDialogOnScreen(page, 'Вещь отправлена');
  await sent.getByLabel('Трек-номер').fill('1234567890');
  await sent.getByRole('button', { name: 'Сохранить' }).click();
  await expect(sent).toBeHidden();
  await expect(card.getByText('1234567890')).toBeVisible();

  // Поставщик получил вещь и вернул деньги
  await shop.reload();
  await shop.getByRole('button', { name: 'Вещь получена' }).click();
  await shop.getByRole('button', { name: /^Вернуть \d/ }).click();
  await expect(shop.getByText('Деньги возвращены').first()).toBeVisible();
  await expectNoHorizontalScroll(shop);
  await audit(shop);
  await page.reload();
  await expect(card.getByText('Деньги возвращены')).toBeVisible();
  await expect(page.getByRole('button', { name: /Оформить возврат/ })).toHaveCount(0);

  await buyer.close();
  await seller.close();
  await support.close();
});
