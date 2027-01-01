import type { Page } from '@playwright/test';
import { audit, buyer, expect, expectNoHorizontalScroll, test } from './fixtures';

const card = (page: Page, slot: string) => page.locator(`main article[data-slot="${slot}"]`);
const title = async (page: Page, slot: string) => (await card(page, slot).getByRole('link', { name: /^Открыть / }).getAttribute('aria-label'))!.replace(/^Открыть |\. .*$/g, '');
const notice = (page: Page) => page.locator('main').getByRole('status').first();
const rub = async (page: Page, testId: string) => Number((await page.getByTestId(testId).textContent())!.replace(/\D/g, ''));

test('капсула: замена закрепляется и переживает «Подобрать заново», открепление её отпускает, закончившаяся вещь заменяется', async ({ page }) => {
  await buyer(page);
  await page.goto('/capsule');
  const first = await title(page, 'gown');

  // Замена: окно держит фокус, выбранная вещь закреплена, сумма другая
  await card(page, 'gown').getByRole('button', { name: /^Заменить/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Заменить: халат' });
  await expect(dialog).toBeVisible();
  await audit(page);
  const picked = (await dialog.getByRole('button', { name: /^Выбрать/ }).first().getAttribute('aria-label'))!.replace('Выбрать: ', '').replace(/, [^,]+$/, '');
  await dialog.getByRole('button', { name: /^Выбрать/ }).first().click();
  await expect(dialog).toBeHidden();
  await expect(card(page, 'gown').getByText('Закреплено')).toBeVisible();
  expect(await title(page, 'gown')).toBe(picked);
  expect(picked).not.toBe(first);
  await expect(notice(page)).toContainText('теперь в капсуле');
  await expect(notice(page)).toBeFocused();

  // «Подобрать заново»: закреплённое остаётся
  await page.getByRole('button', { name: 'Подобрать заново' }).click();
  await expect(notice(page)).toContainText(/Подобрали заново|по-прежнему подходят вам/);
  expect(await title(page, 'gown')).toBe(picked);

  // Открепили — вещь на месте, но больше не закреплена
  await card(page, 'gown').getByRole('button', { name: /^Открепить/ }).click();
  await expect(card(page, 'gown').getByText('Закреплено')).toBeHidden();
  expect(await title(page, 'gown')).toBe(picked);
  await expect(card(page, 'gown').getByRole('button', { name: /^Открепить/ })).toBeHidden();

  // Вещь закончилась: пометка и кнопка, замена приходит с сервера
  await page.route(/\/api\/me\/capsule\?variant=/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    for (const i of body.items) if (i.slot === 'gown') i.unavailable = true;
    await route.fulfill({ response: res, json: body });
  });
  const variants = page.getByRole('group', { name: 'Варианты капсулы' }).getByRole('button');
  await variants.first().click();
  await expect(card(page, 'gown').getByText('Закончилось')).toBeVisible();
  const ended = await title(page, 'gown');
  await card(page, 'gown').getByRole('button', { name: 'Подобрать замену' }).click();
  await expect(card(page, 'gown').getByText('Закончилось')).toBeHidden();
  expect(await title(page, 'gown')).not.toBe(ended);
  await audit(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await expectNoHorizontalScroll(page);
});

test('корзина: повторное добавление не складывает две капсулы, свои вещи остаются', async ({ page }) => {
  await buyer(page);
  // Своя вещь — отдельно от капсулы
  await page.goto('/catalog');
  await page.locator('main a[href^="/product/"]').first().click();
  await page.getByRole('button', { name: 'Добавить в корзину' }).click();
  await expect(page.getByRole('link', { name: '✓ Добавлено в корзину' })).toBeVisible();

  await page.goto('/capsule');
  const variants = page.getByRole('group', { name: 'Варианты капсулы' }).getByRole('button');
  await expect(variants).toHaveCount(3);
  // Подписи вариантов говорят, чем они отличаются
  const labels = await variants.allTextContents();
  expect(new Set(labels.map((l) => l.replace(/^\d · /, ''))).size).toBeGreaterThan(1);
  await page.getByRole('button', { name: 'Добавить капсулу в корзину' }).click();
  await expect(page.getByRole('link', { name: '✓ Капсула в корзине · перейти' })).toBeVisible();

  await variants.nth(1).click();
  await expect(variants.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Заменить капсулу в корзине' }).click();
  const count = await page.locator('main article').filter({ has: page.getByRole('link', { name: /^Открыть / }) }).count();
  await page.getByRole('link', { name: '✓ Капсула в корзине · перейти' }).click();
  await expect(page).toHaveURL(/\/cart$/);
  await expect.poll(() => page.evaluate(() => (JSON.parse(localStorage.getItem('cart-v1') ?? '[]') as { fromCapsule?: boolean }[]).map((l) => Boolean(l.fromCapsule)).sort())).toEqual([false, ...Array(count).fill(true)]);
  // Правка дошла до сервера, и после перезагрузки состав тот же
  await expect.poll(() => page.evaluate(() => localStorage.getItem('cart-unsent'))).toBeNull();
  await page.reload();
  await expect(page.getByText('Персональная капсула')).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('cart-v1') ?? '[]').length)).toBe(count + 1);

  // Последний просмотренный вариант открывается снова
  await page.goto('/capsule');
  await expect(variants.nth(1)).toHaveAttribute('aria-pressed', 'true');
});

test('«Добавить в капсулу» на странице товара: гостю — подбор, с капсулой — замена вещи и новая сумма', async ({ page, browser, baseURL }) => {
  const guest = await browser.newPage({ baseURL });
  await guest.goto('/catalog/kostyumy');
  await guest.locator('main a[href^="/product/"]').first().click();
  await expect(guest.getByRole('button', { name: 'Добавить в капсулу' })).toBeHidden();
  await expect(guest.getByRole('link', { name: 'Подобрать капсулу' }).last()).toHaveAttribute('href', '/quiz/1');
  await guest.close();

  await buyer(page);
  await page.goto('/capsule');
  const before = await rub(page, 'capsule-total');
  const inCapsule = await page.locator('main article').getByRole('link', { name: /^Открыть / }).evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')!.replace(/\. .*$/, '')));
  // Вещь другого вида, чем сейчас в капсуле: костюм вместо топа и брюк или наоборот
  const suit = await card(page, 'suit').count();
  await page.goto(suit ? '/catalog/topy' : '/catalog/kostyumy');
  await page.locator('main a[href^="/product/"]').first().click();
  await expect(page).toHaveURL(/\/product\//);
  const name = (await page.getByRole('heading', { level: 1 }).textContent())!.replace(/, [^,]+$/, '');
  expect(inCapsule).not.toContain(`Открыть ${name}`);
  await page.getByRole('button', { name: 'Добавить в капсулу' }).click();
  await expect(page.getByText(`${name} теперь в капсуле`)).toBeVisible();
  await audit(page);
  await page.getByRole('link', { name: '✓ Открыть капсулу' }).click();
  await expect(page).toHaveURL(/\/capsule\?variant=1$/);
  expect(await title(page, suit ? 'top' : 'suit')).toBe(name);
  await expect(card(page, suit ? 'suit' : 'top')).toHaveCount(0);
  expect(await rub(page, 'capsule-total')).not.toBe(before);
  const prices = await page.locator('main article').evaluateAll((els) => els.map((e) => Number([...e.querySelectorAll('span')].map((x) => x.childNodes[0]?.textContent ?? '').find((x) => /^\d[\d\s]*\s?₽?$/.test(x.trim()) && x.includes('₽'))?.replace(/\D/g, '') ?? 0)));
  expect(await rub(page, 'capsule-total')).toBe(prices.reduce((a, b) => a + b, 0));
});

test('дресс-код «белый» и размер обуви: верх и низ белые, пару просят назвать и подбирают на месте', async ({ page }) => {
  await buyer(page, { dressColor: 'Белый', sizeShoes: null });
  await page.goto('/capsule');
  for (const slot of ['top', 'pants', 'suit', 'dress']) {
    for (const c of await card(page, slot).all()) if (await c.getByRole('link', { name: /^Открыть / }).count()) await expect(c.getByText(/^Белый · /)).toBeVisible();
  }
  await expect(page.getByText('Верх и низ — в цвете, который задаёт клиника')).toBeVisible();
  await expect(card(page, 'shoes').getByText('Укажите размер обуви')).toBeVisible();
  await audit(page);
  await card(page, 'shoes').getByLabel('Российский размер').selectOption('38');
  await card(page, 'shoes').getByRole('button', { name: 'Подобрать обувь' }).click();
  await expect(card(page, 'shoes').getByText(/· RU 38/)).toBeVisible();
});

test('«Назад» с товара показывает капсулу как есть, и в корзину уходит она; отказ виден там, где нажали', async ({ page }) => {
  await buyer(page);
  await page.goto('/capsule');
  await card(page, 'gown').getByRole('button', { name: /^Заменить/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Заменить: халат' });
  await expect(dialog).toBeVisible();
  // Окно закрыли — фокус вернулся на кнопку, которая его открыла
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(card(page, 'gown').getByRole('button', { name: /^Заменить/ })).toBeFocused();
  await card(page, 'gown').getByRole('button', { name: /^Заменить/ }).click();
  await dialog.getByRole('button', { name: /^Выбрать/ }).first().click();
  await expect(card(page, 'gown').getByText('Закреплено')).toBeVisible();
  const picked = await title(page, 'gown');

  await card(page, 'gown').getByRole('link', { name: /^Открыть / }).click();
  await expect(page).toHaveURL(/\/product\//);
  await page.goBack();
  await expect(page).toHaveURL(/\/capsule$/);
  await expect(card(page, 'gown').getByText('Закреплено')).toBeVisible();
  expect(await title(page, 'gown')).toBe(picked);
  await page.getByRole('button', { name: 'Добавить капсулу в корзину' }).click();
  const gown = ((await (await page.request.get('/api/me/capsule?variant=1')).json()).items as { slot: string; variant: { id: string } }[]).find((i) => i.slot === 'gown')!.variant.id;
  await expect.poll(async () => ((await (await page.request.get('/api/cart')).json()).lines as { variantId: string }[]).map((l) => l.variantId)).toContain(gown);

  await page.setViewportSize({ width: 360, height: 740 });
  await page.route('**/api/me/capsule/rebuild*', (route) => route.fulfill({ status: 500, json: { message: 'Сервер не ответил' } }));
  await page.getByRole('button', { name: 'Подобрать заново' }).click();
  await expect(page.getByText('Сервер не ответил')).toBeInViewport();
});
