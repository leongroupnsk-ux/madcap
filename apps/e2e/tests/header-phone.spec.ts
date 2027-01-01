import type { Page } from '@playwright/test';
import { audit, buyer, expect, expectNoHorizontalScroll, signIn, test } from './fixtures';

/** «Моя капсула» в шапке телефона: кнопка первого ряда там скрыта, вместо неё — первый пункт строки разделов */
test.use({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });

const pill = (page: Page) => page.locator('header').getByRole('link', { name: 'Моя капсула' });
const strip = (page: Page) => page.getByRole('navigation', { name: 'Категории' });

test('капсула собрана — «Моя капсула» видна на 360 и 320 px и не уезжает при прокрутке разделов', async ({ page }) => {
  await buyer(page);
  await page.goto('/capsule');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  for (const width of [360, 320]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto('/how');
    // Одна ссылка с таким именем: скрытая кнопка первого ряда скринридеру не видна
    await expect(pill(page)).toHaveCount(1);
    await expect(pill(page)).toBeInViewport({ ratio: 1 });
    const box = (await pill(page).boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(24);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await strip(page).evaluate((el) => (el.scrollLeft = el.scrollWidth));
    await expect(strip(page).getByRole('link').last()).toBeInViewport();
    await expect(pill(page)).toBeInViewport({ ratio: 1 });
    // Разделы не заезжают под кнопку
    expect((await strip(page).boundingBox())!.x).toBeGreaterThanOrEqual(box.x + box.width);
    await expectNoHorizontalScroll(page);
  }
  await audit(page);
  await pill(page).click();
  await expect(page).toHaveURL(/\/capsule$/);

  // На широком экране остаётся кнопка первого ряда, тоже одна
  await page.setViewportSize({ width: 1549, height: 1000 });
  await expect(pill(page)).toHaveCount(1);
  await expect(page.getByRole('navigation', { name: 'Аккаунт' }).getByRole('link', { name: 'Моя капсула' })).toBeVisible();
});

test('шапка на 320 px не растёт в высоту, когда появились счётчики корзины и избранного', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await page.goto('/how');
  const header = page.locator('header').first();
  const empty = (await header.boundingBox())!.height;
  // Корзину и избранное читаем из браузера: сколько в них товаров, шапке всё равно, есть ли они в каталоге
  await page.evaluate(() => {
    const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    localStorage.setItem('cart-v1', JSON.stringify([1, 2].map((i) => ({ variantId: id(i), qty: 99 }))));
    localStorage.setItem('favorites-v1', JSON.stringify(Array.from({ length: 120 }, (_, i) => id(i))));
  });
  await page.reload();
  await expect(header.getByText('99+')).toHaveCount(2);
  expect((await header.boundingBox())!.height).toBe(empty);
  await expectNoHorizontalScroll(page);
});

test('без капсулы строка разделов прежняя', async ({ page }) => {
  await signIn(page);
  await page.goto('/');
  await expect(strip(page)).toBeVisible();
  await expect(pill(page)).toHaveCount(0);
  await expectNoHorizontalScroll(page);
});
