import type { APIRequestContext, Browser } from '@playwright/test';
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

const signedIn = async (browser: Browser, baseURL: string, auth: string, data: object) => {
  const ctx = await browser.newContext({ baseURL, viewport: PHONE, extraHTTPHeaders: { 'X-Forwarded-For': `10.78.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` } });
  await ctx.addInitScript(() => localStorage.setItem('cookie-consent', 'essential'));
  await post(ctx.request, baseURL, auth, data);
  return ctx;
};

test('поддержка в заказе на телефоне: получатель, адрес, письмо, заметка, статус СДЭК и решение спора', async ({ browser, baseURL }) => {
  const email = uniqueEmail();
  const password = newPassword();
  const buyer = await signedIn(browser, baseURL!, '/auth/register', { email, password, passwordRepeat: password, acceptTerms: true });
  const seller = await signedIn(browser, baseURL!, '/auth/login', { email: SUPPLIER, password: process.env.E2E_DEMO_PASSWORD });
  const support = await signedIn(browser, baseURL!, '/auth/login', { email: ADMIN, password: process.env.E2E_DEMO_PASSWORD });

  const product = await (await buyer.request.get(`/api/catalog/products/${PRODUCT}`)).json();
  const variant = product.variants.find((v: { inStock?: boolean; stock?: number }) => v.inStock ?? (v.stock ?? 0) > 0);
  const lines = [{ variantId: variant.id, qty: 1 }];
  const [{ supplierId }] = await post(buyer.request, baseURL!, '/checkout/quote', { lines, cityCode: 44 });
  const points = (await (await buyer.request.get('/api/delivery/points?cityCode=44')).json()) as { code: string; address: string }[];
  const { number, confirmationUrl } = await post(buyer.request, baseURL!, '/orders', {
    lines,
    recipient: { name: 'Анна Тестова', phone: '+7 999 123-45-67', email },
    delivery: { [supplierId]: { type: 'pvz', cityCode: 44, city: 'Москва', pvzCode: points[0]!.code } },
  });
  await post(buyer.request, baseURL!, `/payments/test/${confirmationUrl.split('/pay/test/')[1]}`, { result: 'card' });
  const { items } = await (await seller.request.get(`/api/supplier/orders?q=${number}`)).json();
  const id = items[0].id as string;
  for (const step of ['confirm', 'pack', 'waybill']) await post(seller.request, baseURL!, `/supplier/orders/${id}/${step}`);

  const page = await support.newPage();
  await page.goto(`/admin/orders/${number}`);
  await expect(page.getByRole('heading', { level: 1, name: `№ ${number}` })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await audit(page);

  // Получатель: с клавиатуры
  await page.getByRole('button', { name: 'Изменить получателя' }).press('Enter');
  const recipient = page.getByRole('dialog', { name: 'Данные получателя' });
  await expect(recipient.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  await recipient.getByLabel('Телефон').fill('12');
  await recipient.getByRole('button', { name: 'Сохранить' }).click();
  await expect(recipient.getByRole('alert')).toBeVisible();
  await recipient.getByLabel('Телефон').fill('+7 912 000-11-22');
  await expectNoHorizontalScroll(page);
  await audit(page);
  await recipient.getByRole('button', { name: 'Сохранить' }).press('Enter');
  await expect(recipient).toBeHidden();
  await expect(page.getByText('Данные изменены, покупателю уйдёт письмо об этом')).toBeVisible();
  await expect(page.getByRole('link', { name: '+79120001122' })).toBeVisible();

  // Адрес: другой пункт в том же городе
  await page.getByRole('button', { name: 'Изменить адрес' }).click();
  const address = page.getByRole('dialog', { name: 'Адрес доставки' });
  await address.getByLabel('Пункт выдачи').selectOption(points[1]!.code);
  await expectNoHorizontalScroll(page);
  await audit(page);
  await address.getByRole('button', { name: 'Сохранить адрес' }).click();
  await expect(address).toBeHidden();
  await expect(page.getByText('Адрес изменён, покупателю уйдёт письмо об этом')).toBeVisible();

  await page.getByLabel('Новая заметка').fill('Просил не звонить до обеда');
  await page.getByRole('button', { name: 'Добавить' }).click();
  await expect(page.getByText('Просил не звонить до обеда')).toBeVisible();
  await expect(page.getByLabel('Новая заметка')).toHaveValue('');

  await page.getByRole('button', { name: 'Отправить ещё раз: Заказ оплачен' }).click();
  await expect(page.getByText(`Письмо поставлено в очередь на ${email}`)).toBeVisible();

  // Тестовый СДЭК с каждым опросом продвигает посылку на шаг
  await page.getByRole('button', { name: 'Обновить статус СДЭК' }).click();
  await expect(page.getByText(/^(Статус СДЭК (обновлён|не изменился)|Появился трек-номер)/)).toBeVisible();
  const order = async () => (await (await support.request.get(`/api/admin/orders/${number}`)).json()).shipments[0] as { status: string; cdekUuid: string; items: { id: string }[]; returns: { id: string }[] };
  const { cdekUuid: uuid, items: bought } = await order();
  for (let i = 0; i < 8 && (await order()).status !== 'delivered'; i++) await post(buyer.request, baseURL!, '/delivery/cdek-webhook', { type: 'ORDER_STATUS', uuid, attributes: { code: 'TEST' } });
  expect((await order()).status).toBe('delivered');

  // Спор: шаги покупателя и поставщика проверяет returns.spec, здесь — решение поддержки
  await post(buyer.request, baseURL!, `/orders/${number}/shipments/1/return`, { kind: 'defect', items: [{ itemId: bought[0]!.id, qty: 1 }], reason: 'Разошёлся шов на рукаве' });
  const returnId = (await order()).returns[0]!.id;
  await post(seller.request, baseURL!, `/supplier/returns/${returnId}/reject`, { reason: 'Следы носки' });
  await post(buyer.request, baseURL!, `/orders/${number}/returns/${returnId}/appeal`, { reason: 'Вещь не носила' });
  await page.reload();
  await expect(page.getByText('Покупатель не согласен с отказом: Вещь не носила').first()).toBeVisible();
  await page.getByRole('button', { name: 'Вернуть деньги' }).click();
  const decide = page.getByRole('dialog', { name: 'Вернуть деньги' });
  await audit(page);
  await decide.getByRole('button', { name: 'Вернуть деньги' }).click();
  await expect(decide).toBeHidden();
  await expect(page.getByText('Решено вернуть деньги по заявке')).toBeVisible();
  // О чём спорили, видно и после решения
  await expect(page.getByText('Покупатель не согласен с отказом: Вещь не носила').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Изменить адрес' })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await audit(page);

  await buyer.close();
  await seller.close();
  await support.close();
});
