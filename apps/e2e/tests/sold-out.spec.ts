import { randomInt } from 'node:crypto';
import type { Browser } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, test, uniqueEmail } from './fixtures';

/**
 * Раскупленный товар: страница открывается, купить нельзя, на поступление можно подписаться. Остатки «Костюма «Стиль»» обнуляет
 * сам тест от имени демо-поставщика и после проверки возвращает. Подписка гостя e2e-<время>@example.ru остаётся в dev-базе.
 */
const SUIT = '/product/kostyum-stil-15';
const TITLE = 'Костюм «Стиль»';

type Card = { id: string; slug: string; variants: { id: string; stock: number }[]; media: { id: string; isMain: boolean }[] };

async function seller(browser: Browser, baseURL: string) {
  const ctx = await browser.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL, 'X-Forwarded-For': `10.250.${randomInt(1, 255)}.${randomInt(1, 255)}` } });
  const res = await ctx.request.post('/api/auth/login', { data: { email: 'demo.msk@example.ru', password: process.env.E2E_DEMO_PASSWORD } });
  expect(res.status(), 'вход демо-поставщика').toBe(200);
  const { id } = (await (await ctx.request.get(`/api/catalog/products/${SUIT.split('/').pop()}`)).json()) as { id: string };
  const load = async () => (await (await ctx.request.get(`/api/supplier/products/${id}`)).json()) as Card;
  /** Сохраняет карточку как есть, меняя только остатки */
  const setStock = async (stockOf: (variantId: string) => number) => {
    const now = await load();
    const saved = await ctx.request.put(`/api/supplier/products/${id}`, {
      data: {
        ...now,
        variants: now.variants.map((v) => ({ ...v, stock: stockOf(v.id), stockWas: v.stock })),
        media: { order: now.media.map((m) => m.id), mainId: now.media.find((m) => m.isMain)?.id ?? null },
      },
    });
    expect(saved.status(), await saved.text()).toBe(200);
  };
  return { load, setStock, close: () => ctx.close() };
}

test('товар в наличии: раздел есть в цепочке, в разметке для поисковиков и в ссылке назад', async ({ page }) => {
  await page.goto(SUIT);
  const crumbs = page.getByRole('navigation', { name: 'Хлебные крошки' });
  await expect(crumbs.getByRole('link')).toHaveText(['Каталог', 'Костюмы']);
  await expect(crumbs.getByRole('link', { name: 'Костюмы' })).toHaveAttribute('href', '/catalog/kostyumy');
  await expect(page.getByRole('link', { name: '← К каталогу' })).toHaveAttribute('href', '/catalog/kostyumy');
  const data = (await page.locator('script[type="application/ld+json"]').allTextContents()).map((t) => JSON.parse(t)).flatMap((d) => d['@graph'] ?? [d]);
  const list = data.find((d) => d['@type'] === 'BreadcrumbList') as { itemListElement: { name: string }[] };
  expect(list.itemListElement.map((i) => i.name)).toEqual(['Каталог', 'Костюмы', TITLE]);
});

test('раскупленный товар: страница открывается, купить нельзя, гость подписывается; с поступлением всё как обычно', async ({ page, browser, baseURL }) => {
  const shop = await seller(browser, baseURL!);
  const before = new Map((await shop.load()).variants.map((v) => [v.id, v.stock]));
  const addToCart = page.getByRole('button', { name: 'Добавить в корзину' });
  try {
    await shop.setStock(() => 0);

    const res = await page.goto(SUIT);
    expect(res!.status()).toBe(200);
    await expect(page.getByRole('heading', { name: TITLE, level: 1 })).toBeVisible();
    await expect(page.getByText('Раскуплено', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Посмотреть похожие →' })).toHaveAttribute('href', '/catalog/kostyumy');
    await expect(page.locator('meta[name="robots"][content*="noindex"]')).toHaveCount(0);
    const data = (await page.locator('script[type="application/ld+json"]').allTextContents()).join('\n');
    expect(data).toContain('https://schema.org/OutOfStock');
    expect(data).not.toContain('InStock');
    await expect(addToCart).toHaveCount(0);

    // Размер выбирается, хотя его нет: на него и подписываются
    await page.getByRole('button', { name: 'M — нет в наличии' }).click();
    await expect(page.getByRole('button', { name: 'M — нет в наличии' })).toHaveAttribute('aria-pressed', 'true');
    await expect(addToCart).toHaveCount(0);
    await page.getByRole('button', { name: 'Сообщить о поступлении' }).click();
    await page.getByLabel('Email для уведомления').fill(uniqueEmail());
    await page.getByRole('checkbox', { name: /Согласен на обработку email/ }).check();
    await audit(page);
    await page.getByRole('button', { name: 'Подписаться' }).click();
    await expect(page.getByText('✓ Сообщим о поступлении')).toBeVisible();

    await page.setViewportSize({ width: 360, height: 740 });
    await page.reload();
    await expect(page.getByText('Раскуплено', { exact: true })).toBeVisible();
    await expectNoHorizontalScroll(page);
    await audit(page);
  } finally {
    await shop.setStock((id) => before.get(id) ?? 0);
    await shop.close();
  }
  await page.reload();
  await expect(addToCart).toBeVisible();
  await expect(page.getByText('Раскуплено', { exact: true })).toHaveCount(0);
});
