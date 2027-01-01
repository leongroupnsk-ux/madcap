import type { Page } from '@playwright/test';
import { expect, expectNoHorizontalScroll, test } from './fixtures';

/** Поиск и порядок каталога на телефоне (демо: белые халаты «Классика» и «Классик» — apps/api/prisma/demo.ts). */
test.use({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });

const cards = (page: Page) => page.locator('main a[href^="/product/"]');

test('«белый халат» из строки поиска: подсказки и выдача — белые халаты', async ({ page }) => {
  await page.goto('/');
  const search = page.getByRole('search');
  await search.getByLabel('Поиск по каталогу').fill('белый халат');
  const hint = search.locator('a[href^="/product/"]').first();
  await expect(hint).toContainText(/халат/i);
  await expect(hint).toContainText('Белый');
  await expectNoHorizontalScroll(page);

  await search.getByRole('button', { name: 'Найти' }).click();
  await expect(page).toHaveURL(/\/search\?q=/);
  await expect(page.getByRole('heading', { level: 1, name: /Поиск: «белый халат»/ })).toBeVisible();
  await expect(cards(page).first()).toBeVisible();
  for (const text of await cards(page).allInnerTexts()) {
    expect(text).toMatch(/халат/i);
    expect(text).toContain('Белый');
  }
  await expectNoHorizontalScroll(page);
});

test('сортировка «Популярные» меняет адрес и порядок товаров', async ({ page }) => {
  await page.goto('/catalog');
  await expect(cards(page).first()).toBeVisible();
  const order = () => cards(page).evaluateAll((links) => links.map((a) => a.getAttribute('href')).join(' '));
  const recommended = await order();
  await page.getByLabel('Сортировка').selectOption({ label: 'Популярные' });
  await expect(page).toHaveURL(/[?&]sort=popular/);
  await expect.poll(order).not.toBe(recommended);
  await expectNoHorizontalScroll(page);
});
