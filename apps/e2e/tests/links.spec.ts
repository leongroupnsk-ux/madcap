import type { Page } from '@playwright/test';
import { buyer, expect, test } from './fixtures';

/**
 * Обход внутренних ссылок под каждой ролью: ни одна не ведёт на «Такой страницы нет» или на ошибку.
 * Страницы открываются в браузере, а не читаются запросом: списки кабинета и админки приходят уже после загрузки.
 */

/** Предел страниц на роль: обход не должен расти вместе с каталогом */
const MAX_PAGES = 120;
/** Карточек одного вида (товары, статьи, заказы) и наборов параметров у одного адреса */
const MAX_SIMILAR = 5;
const MAX_QUERIES = 3;
/** Сколько страниц открываем одновременно */
const TABS = 4;

/** Файлы и API — не страницы; по ссылкам отписки и оплаты обход что-нибудь отменил бы или оплатил */
const SKIP = /^\/(api|design|_next|pay)\/|\/unsubscribe$|\.\w{2,5}$/;
const NOT_FOUND = /страницы нет|страница не найдена|page could not be found/i;
/** «/product/halat» → «/product/*»: проверяем несколько карточек каждого вида. Разделы каталога и кабинетов — все */
const kindOf = (path: string) => (path.split('/').length > 3 || /^\/(product|journal|collections)\//.test(path) ? path.replace(/[^/]+$/, '*') : path);

/** Витрина у всех ролей одна: открытое гостем другим ролям повторять незачем */
const visited = new Set<string>();

async function crawl(page: Page, role: string, start: string[]) {
  const origin = new URL(page.url()).origin;
  // Начало обхода открываем, даже если туда уже заходил гость: его с этих страниц могли отправить на вход
  const queue = start.map((path) => ({ path, from: '/' }));
  const seen = new Set(start);
  const similar = new Map<string, number>();
  const broken: string[] = [];
  let opened = 0;
  let skipped = 0;

  const add = (href: string, from: string) => {
    const url = new URL(href, origin + from);
    if (url.origin !== origin || SKIP.test(url.pathname)) return;
    const path = url.pathname + url.search;
    if (seen.has(path) || visited.has(path)) return;
    seen.add(path);
    // Параметры считаем отдельно от самих страниц: «/catalog» открываем всегда, «/catalog?…» — несколько разных
    const kind = url.search ? `${kindOf(url.pathname)}?` : kindOf(url.pathname);
    const n = (similar.get(kind) ?? 0) + 1;
    similar.set(kind, n);
    if (n > (url.search ? MAX_QUERIES : MAX_SIMILAR)) return void skipped++;
    queue.push({ path, from });
  };

  async function visit(tab: Page, { path, from }: { path: string; from: string }) {
    visited.add(path);
    const fail = (what: string) => broken.push(`${path} — ${what} (ссылка на странице ${from})`);
    const res = await tab.goto(path, { waitUntil: 'load' }).catch((e: Error) => e);
    if (res instanceof Error) return fail(res.message.split('\n')[0]!);
    if (res && res.status() >= 400) return fail(`ответ ${res.status()}`);
    // Данные кабинета догружает браузер; страница, которая опрашивает сервер без остановки, обход не держит
    await tab.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
    // «Не найдено» может прийти и с ответом 200, если страница начала отдаваться раньше
    if (await tab.getByRole('heading', { name: NOT_FOUND }).count()) return fail('экран «Такой страницы нет»');
    const hrefs = await tab.locator('a[href]').evaluateAll((els) => els.filter((a) => !a.hasAttribute('download')).map((a) => a.getAttribute('href')!));
    for (const href of hrefs) if (!/^(mailto|tel|blob|data):/.test(href)) add(href, new URL(tab.url()).pathname);
  }

  const tabs = await Promise.all(Array.from({ length: TABS }, () => page.context().newPage()));
  while (queue.length && opened < MAX_PAGES) {
    const batch = queue.splice(0, Math.min(TABS, MAX_PAGES - opened));
    opened += batch.length;
    await Promise.all(batch.map((item, i) => visit(tabs[i]!, item)));
  }
  for (const tab of tabs) await tab.close();
  console.log(`Обход ссылок, ${role}: открыто страниц — ${opened}, похожих пропущено — ${skipped}, не дошли до ${queue.length}`);
  expect(broken, `ссылки ведут в никуда:\n${broken.join('\n')}`).toEqual([]);
  return opened;
}

async function signInDemo(page: Page, email: string) {
  const password = process.env.E2E_DEMO_PASSWORD;
  if (!password) throw new Error('Задайте E2E_DEMO_PASSWORD (pnpm e2e подставляет его сам)');
  await page.goto('/');
  const res = await page.request.post('/api/auth/login', { data: { email, password }, headers: { Origin: new URL(page.url()).origin } });
  expect(res.status(), `вход ${email}`).toBe(200);
}

test.describe('внутренние ссылки', () => {
  // На готовой сборке все роли вместе — около двух минут; next dev собирает каждую страницу при первом открытии
  test.describe.configure({ timeout: 600_000 });

  test('гость: витрина, меню «Каталог» и подвал', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    // Панель меню появляется только по клику
    await page.locator('header').getByRole('link', { name: 'Каталог', exact: true }).click();
    const menu = page.locator('#catalog-menu').getByRole('navigation', { name: 'Каталог' });
    await expect(menu).toBeVisible();
    const links = await menu.locator('a[href]').evaluateAll((els) => els.map((a) => a.getAttribute('href')!));
    expect(links.length).toBeGreaterThan(5);
    expect(await crawl(page, 'гость', [...new Set(['/', ...links])])).toBeGreaterThan(20);
  });

  test('покупатель с капсулой: профиль, капсула, избранное', async ({ page }) => {
    await buyer(page);
    await page.goto('/capsule');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    expect(await crawl(page, 'покупатель', ['/account', '/capsule', '/account/favorites', '/cart', '/checkout'])).toBeGreaterThan(4);
  });

  test('поставщик: кабинет', async ({ page }) => {
    await signInDemo(page, 'demo.msk@example.ru');
    expect(await crawl(page, 'поставщик', ['/supplier'])).toBeGreaterThan(10);
  });

  test('админка', async ({ page }) => {
    await signInDemo(page, 'demo.admin@example.ru');
    expect(await crawl(page, 'админка', ['/admin'])).toBeGreaterThan(15);
  });
});

test('фильтры каталога: «Пройдите подбор» открывает первый шаг анкеты', async ({ page }) => {
  await page.goto('/catalog');
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: /^Фильтры/ }).click();
  await page.getByRole('dialog', { name: 'Фильтры' }).getByRole('link', { name: /Пройдите подбор/ }).click();
  await expect(page).toHaveURL(/\/quiz\/1$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Для кого подбираем?' })).toBeVisible();
});

test('старые адреса: анкета без номера шага и убранная «Карта платформы»', async ({ page, request }) => {
  const redirect = async (path: string) => {
    const res = await request.get(path, { maxRedirects: 0 });
    return [res.status(), new URL(res.headers().location ?? '', 'http://site').pathname];
  };
  expect(await redirect('/quiz')).toEqual([307, '/quiz/1']);
  expect(await redirect('/map')).toEqual([308, '/']);
  await page.goto('/');
  await expect(page.getByRole('contentinfo')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Карта платформы' })).toHaveCount(0);
});
