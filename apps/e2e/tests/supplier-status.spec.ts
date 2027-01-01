import { randomInt } from 'node:crypto';
import type { APIResponse, Browser } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, newPassword, test, uniqueEmail } from './fixtures';

const ADMIN = 'demo.admin@example.ru';
const PHONE = { width: 360, height: 780 };
/** Длинное слово без пробелов: причину пишет сотрудник, и на узком экране она не должна раздвигать страницу */
const REASON = 'Не отвечает на обращения поддержки_0123456789_0123456789_0123456789_0123456789';

/** ИНН организации с верной контрольной цифрой: у каждого прогона свой, два поставщика с одним ИНН невозможны */
function newInn() {
  const digits = Array.from({ length: 9 }, () => randomInt(1, 10));
  const sum = [2, 4, 10, 3, 5, 9, 4, 6, 8].reduce((acc, k, i) => acc + k * digits[i]!, 0);
  return [...digits, (sum % 11) % 10].join('');
}

async function signedIn(browser: Browser, baseURL: string, auth: string, data: object) {
  const ctx = await browser.newContext({ baseURL, viewport: PHONE, extraHTTPHeaders: { 'X-Forwarded-For': `10.78.${randomInt(1, 255)}.${randomInt(1, 255)}` } });
  await ctx.addInitScript(() => localStorage.setItem('cookie-consent', 'essential'));
  const post = (path: string, body: object = {}) => ctx.request.post(`/api${path}`, { data: body, headers: { Origin: baseURL }, failOnStatusCode: false });
  const r = await post(auth, data);
  expect(r.ok(), `${auth}: ${r.status()}`).toBe(true);
  return { ctx, post };
}

/** Владелец демо-поставщика «Форма+». Его товары другие сценарии не трогают, а после проверки продажи возобновляются */
const SELLER = 'demo.spb@example.ru';

test('кабинет: приостановленному — причина над каждым разделом, заблокированному — экран с причиной и выходом', async ({ browser, baseURL }) => {
  const password = process.env.E2E_DEMO_PASSWORD!;
  const seller = await signedIn(browser, baseURL!, '/auth/login', { email: SELLER, password });
  const support = await signedIn(browser, baseURL!, '/auth/login', { email: ADMIN, password });
  const find = async () => (await (await support.ctx.request.get(`/api/admin/suppliers?q=${encodeURIComponent(SELLER)}`)).json()).items[0] as { id: string; status: string };
  const { id: supplierId, status } = await find();
  const setStatus = (from: string, to: string) => support.post(`/admin/suppliers/${supplierId}/status`, { from, to, reason: REASON });
  // Прошлый прогон мог оборваться на полпути
  if (status !== 'active') expect((await setStatus(status, 'active')).ok()).toBe(true);
  try {
    await check(seller, setStatus);
  } finally {
    await setStatus((await find()).status, 'active');
    await seller.ctx.close();
    await support.ctx.close();
  }
});

async function check(seller: Awaited<ReturnType<typeof signedIn>>, setStatus: (from: string, to: string) => Promise<APIResponse>) {
  const paused = await setStatus('active', 'paused');
  expect(paused.ok(), `приостановка: ${paused.status()}`).toBe(true);

  const page = await seller.ctx.newPage();
  for (const path of ['/supplier/orders', '/supplier/products', '/supplier']) {
    await page.goto(path);
    await expect(page.getByText(`Продажи приостановлены: ${REASON}.`)).toBeVisible();
    await expect(page.getByText('Текущие заказы отправляйте как обычно.')).toBeVisible();
    await expectNoHorizontalScroll(page);
  }
  await audit(page);

  expect((await setStatus('paused', 'blocked')).ok()).toBe(true);
  // Кабинет был открыт: «Заказы» просит сам браузер, «Аналитику» собирает сервер — оба пути ведут на экран блокировки
  await page.getByRole('navigation', { name: 'Кабинет поставщика' }).getByRole('link', { name: 'Заказы' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Кабинет заблокирован' })).toBeVisible();
  await page.goto('/supplier/analytics');
  await expect(page.getByRole('heading', { level: 1, name: 'Кабинет заблокирован' })).toBeVisible();
  await expect(page.getByText(`Причина: ${REASON}`)).toBeVisible();
  await expect(page.getByText('Напишите в поддержку, чтобы узнать, что делать дальше.')).toBeVisible();
  await expectNoHorizontalScroll(page);
  await audit(page);

  await page.getByRole('button', { name: 'Выйти' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/supplier\/login$/);
}

test('доступ выдали аккаунту, который завели раньше: кабинет откроет новый пароль из письма, и экран говорит, где его взять', async ({ browser, baseURL }) => {
  const email = uniqueEmail();
  const password = newPassword();
  const seller = await signedIn(browser, baseURL!, '/auth/register', { email, password, passwordRepeat: password, acceptTerms: true });
  const support = await signedIn(browser, baseURL!, '/auth/login', { email: ADMIN, password: process.env.E2E_DEMO_PASSWORD! });
  const applied = await seller.post('/supplier-applications', { company: 'ООО Проверка почты', inn: newInn(), contactName: 'Ирина', phone: '+7 999 123-45-67', email, assortment: 'скраб-костюмы', acceptPdn: true });
  expect(applied.ok(), `заявка: ${applied.status()}`).toBe(true);
  const approved = await support.post(`/admin/applications/${(await applied.json()).id}/approve`);
  expect(approved.ok(), `одобрение: ${approved.status()}`).toBe(true);

  const page = await seller.ctx.newPage();
  for (const path of ['/supplier/orders', '/supplier']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1, name: 'Подтвердите почту' })).toBeVisible();
  }
  await expectNoHorizontalScroll(page);
  await audit(page);
  await page.getByRole('link', { name: 'Получить ссылку' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Отправить ссылку' }).click();
  await expect(page.getByRole('heading', { name: 'Проверьте почту' })).toBeVisible();

  const { supplierId } = await approved.json();
  await support.post(`/admin/suppliers/${supplierId}/status`, { from: 'active', to: 'blocked', reason: 'Поставщик автотеста' });
  await seller.ctx.close();
  await support.ctx.close();
});
