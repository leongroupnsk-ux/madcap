import { randomInt } from 'node:crypto';
import { expect, expectNoHorizontalScroll, signIn, test } from './fixtures';

/**
 * Адреса страниц с испорченными параметрами: обрезанные мессенджером, склеенные, подобранные роботом.
 * Ответ — страница или «Такой страницы нет», но не экран сбоя: его код 500 увидел бы и поисковик. То же для API —
 * apps/api/test/bad-links.e2e.test.ts.
 */

const EMOJI = encodeURIComponent('🩺');
/** Значения уже закодированы для адреса, часть — неверно */
const VALUES = ['', '%', '%zz', '%E0%A4%A', '%ED%A0%BD', 'a'.repeat(99) + EMOJI, 'a'.repeat(3000), '-1', '9'.repeat(30), 'NaN', '1e999', '__proto__', '%5B%5C(', '..%2F..%2Fetc%2Fpasswd', '%2F%2Fexample.com'];
/** Одно и то же имя дважды Next.js отдаёт списком, а не строкой */
const query = (name: string) => VALUES.flatMap((v) => [`${name}=${v}`, `${name}=x&${name}=${v}`, `${name}[a]=${v}`]);

const PAGES: [string, string[]][] = [
  ['/catalog', ['q', 'page', 'size', 'priceFrom', 'sort']],
  ['/search', ['q', 'page']],
  ['/capsule', ['variant']],
  ['/login', ['next']],
  ['/register', ['next']],
  ['/reset-password', ['token']],
  ['/verify-email', ['token']],
  ['/unsubscribe', ['token']],
  ['/restock/unsubscribe', ['token']],
  ['/review-invites/unsubscribe', ['token']],
  ['/supplier/invite', ['token']],
];
/** Страницы, у которых параметр — часть пути */
const PATHS = ['/catalog/', '/product/', '/journal/', '/collections/', '/legal/', '/quiz/', '/premium/quiz/', '/account/orders/', '/pay/test/', '/admin/orders/', '/supplier/orders/'];
/** Пустое значение — это уже другая страница, а «..» браузер сворачивает сам */
const SEGMENTS = [EMOJI, 'a'.repeat(3000), '-1', '0', '1.5', '9'.repeat(30), 'NaN', '1e999', '__proto__', '%5B%5C(', '%25', '..%2F..%2Fetc%2Fpasswd', '00000000-0000-0000-0000-000000000000'];

/** Каждый запрос — с нового адреса: после предела запросов ответы были бы об этом, а не о параметрах */
const headers = () => ({ 'X-Forwarded-For': `10.${randomInt(1, 255)}.${randomInt(1, 255)}.${randomInt(1, 255)}` });
/** Адрес уходит как есть: браузер и page.request исправили бы неверное кодирование */
async function odd(baseURL: string, urls: string[], ok: number[]) {
  const bad: string[] = [];
  for (let i = 0; i < urls.length; i += 6) {
    await Promise.all(
      urls.slice(i, i + 6).map(async (u) => {
        const res = await fetch(baseURL + u, { headers: headers() });
        await res.arrayBuffer();
        if (!ok.includes(res.status)) bad.push(`${u.slice(0, 120)} → ${res.status}`);
      }),
    );
  }
  return bad;
}

test('страницы с неверными параметрами: 200 или 404', async ({ baseURL }) => {
  test.setTimeout(600_000);
  expect(await odd(baseURL!, PAGES.flatMap(([path, names]) => names.flatMap((n) => query(n).map((q) => `${path}?${q}`))), [200, 404])).toEqual([]);
});

test('неверная часть пути: 200 или 404', async ({ baseURL }) => {
  test.setTimeout(600_000);
  expect(await odd(baseURL!, PATHS.flatMap((p) => SEGMENTS.map((s) => p + s)), [200, 404])).toEqual([]);
});

test('путь, который не расшифровать, — ошибка ссылки, а не сайта', async ({ baseURL }) => {
  test.setTimeout(600_000);
  expect(await odd(baseURL!, PATHS.flatMap((p) => ['%', '%zz', '%E0%A4%A', '%ED%A0%BD'].map((s) => p + s)), [400, 404])).toEqual([]);
});

test('в браузере: повторённые и длинные параметры не ломают страницу', async ({ page }) => {
  await page.goto(`/search?q=${'ж'.repeat(300)}&q=другое`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(`Поиск: «${'ж'.repeat(100)}» · 0`);
  await page.setViewportSize({ width: 360, height: 780 });
  await expectNoHorizontalScroll(page);

  await page.goto('/login?next=/cart&next=/account');
  await expect(page.getByRole('link', { name: 'Создать аккаунт' }).first()).toHaveAttribute('href', `/register?next=${encodeURIComponent('/cart')}`);

  await page.goto('/verify-email?token=a&token=b');
  await expect(page.getByRole('heading', { level: 1, name: 'Ссылка не сработала' })).toBeVisible();
});

test('вошедшему: повторённый next ведёт по первому адресу', async ({ page }) => {
  await signIn(page);
  await page.goto('/login?next=/cart&next=/account');
  await expect(page).toHaveURL(/\/cart$/);
});

test('рекламные метки остаются в адресе перехода, но не идут в ссылки каталога и запросы', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => r.url().includes('/api/catalog/products?') && asked.push(r.url()));
  await page.goto('/catalog?utm_source=direct&yclid=123&perPage=2');
  // Метрика читает метки из адреса первой страницы: перенаправлять с него нельзя
  await expect(page).toHaveURL(/utm_source=direct&yclid=123/);

  const pager = page.getByRole('navigation', { name: 'Страницы' });
  await expect(pager.getByRole('link', { name: '2', exact: true })).toHaveAttribute('href', '/catalog?page=2&perPage=2');
  await page.getByRole('button', { name: 'Показать ещё' }).click();
  await expect.poll(() => asked.length).toBe(1);

  await page.getByRole('button', { name: 'Фильтры' }).click();
  const panel = page.getByRole('dialog', { name: 'Фильтры' });
  await expect.poll(() => asked.length).toBe(2);
  expect(asked.filter((u) => /utm_|yclid/.test(u))).toEqual([]);
  await panel.getByRole('button', { name: /^Показать/ }).click();
  await expect(page).toHaveURL(/\/catalog\?perPage=2$/);
});
