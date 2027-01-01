import type { APIRequestContext, Page } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, test } from './fixtures';

/** Что видит поисковик: robots.txt, карта сайта, заголовки разделов, канонические адреса и noindex */

type Section = { name: string; slug: string; children: { name: string; slug: string }[] };
const json = async <T>(request: APIRequestContext, path: string) => (await (await request.get(`/api${path}`)).json()) as T;
/** Разделы, в которых есть товары, — те, что показаны на сайте */
const filled = async (request: APIRequestContext) => (await json<Section[]>(request, '/catalog/categories')).flatMap((c) => [c, ...c.children]);
/** Раздел без товаров: в демо-каталоге такие есть (юбки, толстовки) */
async function emptySection(request: APIRequestContext) {
  const shown = new Set((await filled(request)).map((c) => c.slug));
  const all = (await json<{ categories: { name: string; slug: string }[] }>(request, '/dictionaries')).categories;
  const empty = all.find((c) => !shown.has(c.slug));
  expect(empty, 'в демо-каталоге нет пустого раздела').toBeTruthy();
  return empty!;
}

const canonical = async (page: Page) => {
  const url = new URL((await page.locator('link[rel="canonical"]').getAttribute('href'))!);
  return url.pathname + url.search;
};
const robotsMeta = (page: Page) => page.locator('meta[name="robots"]');

/** Закрыт ли адрес: самое длинное подходящее правило, при равной длине — разрешающее. Так читают файл Яндекс и Google */
function closedBy(robots: string) {
  const rules = [...robots.matchAll(/^(Allow|Disallow):[ \t]*(\S+)/gim)].map(([, kind, path]) => ({ allow: kind!.toLowerCase() === 'allow', path: path! }));
  const fits = (rule: string, url: string) => (rule.endsWith('$') ? url === rule.slice(0, -1) : url.startsWith(rule));
  return (url: string) => {
    const best = rules.filter((r) => fits(r.path, url)).sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow))[0];
    return best ? !best.allow : false;
  };
}

test('robots.txt: кабинеты и личные страницы закрыты, «Поставщикам» и витрина открыты', async ({ request }) => {
  const text = await (await request.get('/robots.txt')).text();
  test.skip(/^Disallow: \/$/m.test(text), 'стенд закрыт от поисковиков целиком (SITE_NOINDEX=1)');
  const closed = closedBy(text);
  for (const url of ['/', '/suppliers', '/suppliers?utm_source=ya', '/catalog', '/catalog/halaty', '/catalog?page=2', '/product/supplier', '/journal', '/how', '/premium', '/legal/offer', '/api/files/public/products/1.webp'])
    expect(closed(url), url).toBe(false);
  for (const url of [
    '/supplier', '/supplier/', '/supplier/orders', '/supplier?next=1', '/admin', '/admin/orders', '/account', '/account/orders/1', '/cart', '/capsule', '/capsule?variant=2', '/checkout', '/search?q=1', '/quiz/1',
    '/login', '/login?next=/account', '/register', '/reset-password?token=1', '/verify-email?token=1', '/orders/1/result', '/pay/test/1', '/unsubscribe?token=1', '/restock/unsubscribe?token=1', '/review-invites/unsubscribe?token=1', '/api/catalog/products',
  ]) expect(closed(url), url).toBe(true);
});

test('карта сайта: разделы с товарами и «Поставщикам» есть, пустых разделов и служебных страниц нет', async ({ request }) => {
  const xml = await (await request.get('/sitemap.xml')).text();
  const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, url]) => new URL(url!).pathname);
  const sections = paths.filter((p) => p.startsWith('/catalog/')).map((p) => p.slice('/catalog/'.length));
  expect(sections.sort()).toEqual((await filled(request)).map((c) => c.slug).sort());
  expect(sections).not.toContain((await emptySection(request)).slug);
  expect(paths).toEqual(expect.arrayContaining(['/', '/catalog', '/suppliers']));
  expect(paths.filter((p) => /^\/(map|supplier|admin|account|quiz|search)(\/|$)/.test(p))).toEqual([]);
  expect(new Set(paths).size).toBe(paths.length);
});

test('у каждого раздела свой заголовок, заголовок вкладки и описание', async ({ page, request }) => {
  const titles = new Map<string, string>();
  const descriptions = new Map<string, string>();
  for (const s of await filled(request)) {
    await page.goto(`/catalog/${s.slug}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(s.name);
    const title = await page.title();
    const about = (await page.locator('meta[name="description"]').getAttribute('content'))!;
    expect(titles.get(title), `«${title}» уже у другого раздела`).toBeUndefined();
    expect(descriptions.get(about), `«${about}» уже у другого раздела`).toBeUndefined();
    titles.set(title, s.slug);
    descriptions.set(about, s.slug);
    expect(about).toMatch(/: \d+ модел(ь|и|ей) в наличии от [\d\s]+([,]\d+)? ₽\. Бренды: \S/);
    expect(await canonical(page)).toBe(`/catalog/${s.slug}`);
    await expect(robotsMeta(page)).toHaveCount(0);
    const ld = JSON.parse((await page.locator('script[type="application/ld+json"]').first().textContent())!);
    expect(ld['@type']).toBe('BreadcrumbList');
    expect(ld.itemListElement.at(-1)).toMatchObject({ name: s.name });
  }
});

test('пустой раздел по прямому адресу: честный текст, ссылка на каталог, noindex; неизвестный — 404', async ({ page, request }) => {
  const empty = await emptySection(request);
  const res = await page.goto(`/catalog/${empty.slug}`);
  expect(res!.status()).toBe(200);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(empty.name);
  const main = page.locator('main');
  await expect(main.getByText('В этом разделе пока нет товаров.')).toBeVisible();
  await expect(main.getByText(/Попробуйте убрать часть фильтров/)).toHaveCount(0);
  await expect(main.getByRole('button', { name: /^Фильтры/ })).toHaveCount(0);
  await expect(robotsMeta(page)).toHaveAttribute('content', 'noindex, follow');
  // Ни в меню, ни в чипах этого раздела нет
  await expect(page.locator(`header a[href="/catalog/${empty.slug}"]`)).toHaveCount(0);
  await expect(main.locator(`a[href="/catalog/${empty.slug}"]:not(nav a)`)).toHaveCount(0);
  await audit(page);
  await page.setViewportSize({ width: 360, height: 780 });
  await expectNoHorizontalScroll(page);
  await main.getByRole('link', { name: 'Посмотреть весь каталог' }).click();
  await expect(page).toHaveURL(/\/catalog$/);

  expect((await request.get('/catalog/takogo-razdela-net')).status()).toBe(404);
});

test('noindex — только у фильтров: метки рекламы и номер страницы каталог не закрывают', async ({ page, request }) => {
  const section = (await filled(request))[0]!;
  for (const path of ['/catalog', `/catalog/${section.slug}`]) {
    await page.goto(`${path}?utm_source=ya&utm_campaign=x&yclid=1&gclid=2&from=mail`);
    await expect(robotsMeta(page)).toHaveCount(0);
    expect(await canonical(page)).toBe(path);
    for (const filter of ['sale=1', 'size=M', 'sort=price_asc', 'gender=female&utm_source=ya']) {
      await page.goto(`${path}?${filter}`);
      await expect(robotsMeta(page)).toHaveAttribute('content', 'noindex, follow');
      expect(await canonical(page)).toBe(path);
    }
    // Пустой параметр ничего не отбирает
    await page.goto(`${path}?size=`);
    await expect(robotsMeta(page)).toHaveCount(0);
  }
  const { pages } = await json<{ pages: number }>(request, '/catalog/products');
  if (pages > 1) {
    await page.goto('/catalog?page=2&utm_source=ya');
    await expect(robotsMeta(page)).toHaveCount(0);
    expect(await canonical(page)).toBe('/catalog?page=2');
    await expect(page).toHaveTitle(/страница 2/);
  }
});

test('бренд и распродажа из меню называются по фильтру', async ({ page, request }) => {
  const { facets } = await json<{ facets: { brands: { slug: string; name: string }[] } }>(request, '/catalog/products?perPage=1');
  const brand = facets.brands[0]!;
  await page.goto(`/catalog?brand=${encodeURIComponent(brand.slug)}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Каталог: ${brand.name}`);
  await expect(robotsMeta(page)).toHaveAttribute('content', 'noindex, follow');
  await page.goto('/catalog?sale=1');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Распродажа');
});

test('распродажа, в которой ничего нет: текст про скидки, а не про фильтры, которых покупатель не ставил', async ({ page, request }) => {
  let section: Pick<Section, 'slug'> | undefined;
  for (const s of await filled(request)) if (!section && (await json<{ total: number }>(request, `/catalog/products?category=${s.slug}&sale=1`)).total === 0) section = s;
  test.skip(!section, 'в каждом разделе демо-каталога есть скидки');
  const main = page.locator('main');
  await page.goto(`/catalog/${section!.slug}?sale=1`);
  await expect(main.getByText('Сейчас нет товаров со скидкой.')).toBeVisible();
  await expect(main.getByText(/Попробуйте убрать часть фильтров/)).toHaveCount(0);
  await main.getByRole('link', { name: 'Посмотреть весь раздел' }).click();
  await expect(page).toHaveURL(new RegExp(`/catalog/${section!.slug}$`));
  // Вместе с другими фильтрами — прежний текст
  await page.goto(`/catalog/${section!.slug}?sale=1&gender=female`);
  await expect(main.getByText(/Попробуйте убрать часть фильтров/)).toBeVisible();
});

test('поиск ничего не нашёл: про фильтры говорим, только если они стоят', async ({ page }) => {
  const main = page.locator('main');
  await page.goto('/catalog?q=щщыъщщыъ');
  await expect(main.getByText('Ничего не нашли. Попробуйте написать запрос иначе.')).toBeVisible();
  await expect(main.getByRole('link', { name: 'Посмотреть весь каталог' })).toHaveAttribute('href', '/catalog');
  await page.goto('/catalog?q=щщыъщщыъ&gender=female');
  await expect(main.getByText('Ничего не нашли. Попробуйте убрать часть фильтров.')).toBeVisible();
  await expect(main.getByRole('link', { name: 'Сбросить фильтры' })).toBeVisible();
});

test('«Поставщикам»: свой заголовок, описание и канонический адрес', async ({ page }) => {
  await page.goto('/suppliers?utm_source=ya');
  await expect(page).toHaveTitle(/^Поставщикам: продажа медицинской одежды/);
  await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', /медодежду медикам/);
  expect(await canonical(page)).toBe('/suppliers');
  await expect(robotsMeta(page)).toHaveCount(0);
});

test('«Витрина» админки: у пункта меню с пустым разделом подсказка, что на сайте его нет', async ({ page, request }) => {
  const empty = await emptySection(request);
  await page.goto('/');
  const login = await page.request.post('/api/auth/login', { data: { email: 'demo.admin@example.ru', password: process.env.E2E_DEMO_PASSWORD }, headers: { Origin: new URL(page.url()).origin } });
  expect(login.status()).toBe(200);
  await page.goto('/admin/storefront');
  // Подсказка меняется, пока набирают ссылку; настройки стенда не сохраняем
  const href = page.getByLabel('Ссылка пункта 1', { exact: true });
  await href.fill(`/catalog/${empty.slug}`);
  await expect(page.getByText('раздел пуст — на сайте не показан').first()).toBeVisible();
  await href.fill('/catalog/takogo-razdela-net');
  await expect(page.getByText('такого раздела нет — на сайте не показан')).toBeVisible();
});
