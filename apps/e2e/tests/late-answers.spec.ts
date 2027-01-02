import { randomInt } from 'node:crypto';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * Списки кабинета и админки, когда фильтр меняют быстрее, чем отвечает сервер. Под выбранным фильтром — только его строки и его отказ:
 * ни опоздавший ответ на прежний фильтр, ни прежние строки, ни отмеченное в них сюда не попадают. Отказы без спешки — section-errors.spec.ts.
 */

type Who = 'admin' | 'supplier';
type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>;
const sessions: Partial<Record<Who, Cookies>> = {};

test.beforeAll(async ({ browser, baseURL }) => {
  sessions.admin = await login(browser, baseURL!, 'demo.admin@example.ru');
  sessions.supplier = await login(browser, baseURL!, 'demo.msk@example.ru');
});

async function login(browser: Browser, baseURL: string, email: string) {
  const ctx = await browser.newContext({ baseURL, extraHTTPHeaders: { 'X-Forwarded-For': `10.79.${randomInt(1, 255)}.${randomInt(1, 255)}` } });
  const res = await ctx.request.post('/api/auth/login', { data: { email, password: process.env.E2E_DEMO_PASSWORD } });
  expect(res.status(), `вход ${email}`).toBe(200);
  const cookies = await ctx.cookies();
  await ctx.close();
  return cookies;
}

/** Три фильтра каждого списка: с каким открыли, на какой сервер отвечает долго и какой выбрали после него */
type Filter = 'start' | 'slow' | 'fast';
const TITLE: Record<Filter, string> = { start: 'Начальная', slow: 'Опоздавшая', fast: 'Нужная' };
const ID: Record<Filter, string> = { start: '00000000-0000-4000-8000-000000000001', slow: '00000000-0000-4000-8000-000000000002', fast: '00000000-0000-4000-8000-000000000003' };
const DAY = '2026-12-10T09:00:00Z';
const BROKEN = 'Сервер временно не отвечает. Попробуйте ещё раз.';

type List = {
  who: Who;
  path: string;
  api: RegExp;
  /** Фильтр в запросе к API: имя параметра и три значения */
  param: string;
  values: Record<Filter, string>;
  pick: (page: Page, value: string) => Promise<unknown>;
  body: (id: string, title: string) => object;
  /** Действие над строкой, после которого список запрашивается заново */
  act?: { url: string; click: (page: Page) => Promise<void> };
  /** Галочка строки и то, что видно, когда отмечена одна */
  tick?: { box: (title: string) => string; told: string };
};
const select = (label: string) => (page: Page, value: string) => page.getByLabel(label, { exact: true }).selectOption(value);
const chip = (names: Record<string, RegExp>) => (page: Page, value: string) => page.getByRole('main').getByRole('button', { name: names[value]! }).click();

const LISTS: Record<string, List> = {
  'заказы поставщика': {
    who: 'supplier', path: '/supplier/orders?status=all', api: /\/api\/supplier\/orders\?/, param: 'status', values: { start: 'all', slow: 'new', fast: 'packed' },
    pick: select('Статус заказов'),
    body: (id, number) => ({ items: [{ id, number, createdAt: DAY, paidAt: DAY, status: 'new', overdue: false, shipBy: null, returnAction: false, items: ['Халат'], goodsTotal: 500_000, deliveryType: 'pvz', address: 'Москва', eta: null, customer: 'Анна', trackNo: null, hasWaybill: true }] }),
    act: { url: '**/api/supplier/orders/*/confirm', click: (page) => page.getByRole('button', { name: 'Подтвердить' }).click() },
    tick: { box: (title) => `Выбрать отправление ${title} для печати`, told: 'Выбрано: 1' },
  },
  'товары поставщика': {
    who: 'supplier', path: '/supplier/products', api: /\/api\/supplier\/products\?/, param: 'status', values: { start: '', slow: 'draft', fast: 'hidden' },
    pick: select('Статус'),
    body: (id, title) => ({ total: 1, page: 1, pages: 1, items: [{ id, title, brand: 'Бренд', sku: 'А-1', thumbUrl: null, priceFrom: 500_000, sizes: 'M', stock: 3, moderationStatus: 'published', takenDown: false, rejectReason: null, hasPendingRevision: false, source: 'manual' }] }),
    act: {
      url: '**/api/supplier/products/bulk-hide',
      click: async (page) => {
        await page.getByRole('checkbox', { name: /^Выбрать / }).check();
        await page.getByRole('button', { name: 'Снять с витрины (1)' }).click();
      },
    },
    tick: { box: (title) => `Выбрать ${title}`, told: 'Снять с витрины (1)' },
  },
  'материалы в админке': {
    who: 'admin', path: '/admin/content', api: /\/api\/admin\/content\?/, param: 'status', values: { start: '', slow: 'published', fast: '' },
    pick: chip({ published: /^Опубликованы/, '': /^В очереди/ }),
    body: (id, title) => ({ counts: { pending: 1, published: 1 }, total: 1, items: [{ kind: 'article', id, title, supplier: 'ООО', since: DAY }] }),
  },
  'модерация товаров': {
    who: 'admin', path: '/admin/moderation', api: /\/api\/admin\/moderation\?/, param: 'tab', values: { start: '', slow: 'revisions', fast: 'live' },
    pick: chip({ revisions: /^Правки/, live: /^На витрине/ }),
    body: (id, title) => ({
      counts: { new: 1, revisions: 1, live: 1 }, suppliers: [], total: 1, page: 1, pages: 1,
      items: [{ id, productId: id, slug: 'x', status: 'pending', onSite: false, title, brand: 'Бренд', category: 'Халаты', gender: 'женский', premium: false, priceFrom: 500_000, priceTo: 500_000, oldPrice: null, colors: [], sizes: 'M', stock: 3, fabric: null, intro: null, photos: [], videos: 0, supplier: { id, name: 'ООО', status: 'active', payouts: true }, missing: [], notes: [], past: null, since: DAY, changes: [] }],
    }),
    tick: { box: (title) => `Выбрать ${title}`, told: 'Выбрано: 1' },
  },
  'заказы в админке': {
    who: 'admin', path: '/admin/orders', api: /\/api\/admin\/orders\?/, param: 'status', values: { start: '', slow: 'paid', fast: 'cancelled' },
    pick: chip({ paid: /^Оплачены$/, cancelled: /^Отменены$/ }),
    body: (_, number) => [{ number, createdAt: DAY, status: 'paid', paymentStatus: 'succeeded', total: 500_000, customer: 'Анна', email: 'anna@example.ru', shipments: [] }],
  },
  'пользователи в админке': {
    who: 'admin', path: '/admin/users', api: /\/api\/admin\/users\?/, param: 'q', values: { start: '', slow: 'anna', fast: 'boris' },
    pick: (page, value) => page.getByLabel('Поиск').fill(value),
    body: (id, email) => [{ id, email, phone: null, role: 'buyer', createdAt: DAY, lastActiveAt: DAY, orders: 0, blockedAt: DAY, blockReason: 'Причина', suppliers: [] }],
    act: { url: '**/api/admin/users/*/unblock', click: (page) => page.getByRole('button', { name: 'Разблокировать' }).click() },
  },
};

/** Открытый список, у которого ответ на любой фильтр можно придержать или заменить отказом */
async function open(page: Page, list: List) {
  // «Материалы» знают только два фильтра: начальный и последний у них совпадают, различает их порядок запросов
  let opened = false;
  const filterOf = (url: string): Filter => {
    const value = new URL(url).searchParams.get(list.param) ?? '';
    return value === list.values.slow ? 'slow' : value === list.values.start && !(opened && list.values.start === list.values.fast) ? 'start' : 'fast';
  };
  const asks: Filter[] = [];
  const held: Partial<Record<Filter, Promise<void>>> = {};
  const broken = new Set<Filter>();
  await page.route(list.api, async (r) => {
    const filter = filterOf(r.request().url());
    asks.push(filter);
    await held[filter];
    await r.fulfill(broken.has(filter) ? { status: 500, json: { statusCode: 500, message: BROKEN } } : { json: list.body(ID[filter], TITLE[filter]) });
  });
  await page.context().addCookies(sessions[list.who]!);
  await page.goto(list.path);
  const row = (filter: Filter) => page.getByRole('main').getByText(TITLE[filter]);
  await expect(row('start')).toBeVisible();
  await page.waitForLoadState('networkidle');
  opened = true;
  asks.length = 0;

  /** Выбрать фильтр и дождаться, что его запрос ушёл */
  const pick = async (filter: Filter) => {
    const sent = page.waitForRequest((q) => list.api.test(q.url()) && filterOf(q.url()) === filter);
    await list.pick(page, list.values[filter]);
    await sent;
  };
  /** Придержать ответ. Отпускает возвращённая функция: она ждёт, пока страница его получит и перерисуется */
  const hold = (filter: Filter) => {
    let go = () => {};
    held[filter] = new Promise((done) => (go = done));
    return async () => {
      const answered = page.waitForResponse((a) => list.api.test(a.url()) && filterOf(a.url()) === filter);
      delete held[filter];
      go();
      await (await answered).finished();
      await painted(page);
    };
  };
  return { row, pick, hold, broken, asks };
}
/** «Ничего не изменилось» можно проверять, только когда страница успела бы измениться */
const painted = (page: Page) => page.evaluate(() => new Promise<void>((done) => setTimeout(() => requestAnimationFrame(() => setTimeout(done, 50)), 50)));
const loading = (page: Page) => page.getByRole('main').getByText('Загружаем…');
const alert = (page: Page) => page.getByRole('main').getByRole('alert');

for (const [name, list] of Object.entries(LISTS)) {
  test.describe(name, () => {
    for (const late of ['ответ', 'отказ'] as const) {
      test(`опоздавший ${late} на прежний фильтр не ложится поверх нового`, async ({ page }) => {
        const { row, pick, hold, broken } = await open(page, list);
        if (late === 'отказ') broken.add('slow');
        const release = hold('slow');
        await pick('slow');
        await pick('fast');
        await expect(row('fast')).toBeVisible();
        await release();
        await expect(row('fast')).toBeVisible();
        await expect(row('slow')).toHaveCount(0);
        await expect(alert(page)).toHaveCount(0);
        await expect(loading(page)).toHaveCount(0);
      });
    }

    test('пока новый фильтр грузится, прежних строк под ним нет', async ({ page }) => {
      const { row, pick, hold } = await open(page, list);
      const release = hold('slow');
      await pick('slow');
      await expect(loading(page)).toBeVisible();
      await expect(row('start')).toHaveCount(0);
      await release();
      await expect(row('slow')).toBeVisible();
      await expect(loading(page)).toHaveCount(0);
    });

    test('«Повторить» держит фокус, пока идёт запрос, и спрашивает тот же фильтр', async ({ page }) => {
      const { row, pick, hold, broken, asks } = await open(page, list);
      broken.add('slow');
      await pick('slow');
      await expect(alert(page)).toContainText(BROKEN);
      await expect(row('start')).toHaveCount(0);
      broken.clear();
      const release = hold('slow');
      await alert(page).getByRole('button', { name: 'Повторить' }).click();
      await expect(alert(page).getByRole('button', { name: 'Загружаем…' })).toBeFocused();
      await release();
      await expect(row('slow')).toBeVisible();
      await expect(alert(page)).toHaveCount(0);
      expect(asks).toEqual(['slow', 'slow']);
    });

    const { act, tick } = list;
    if (act)
      test('фильтр сменили, пока действие выполнялось, — обновляется открытый список, а не прежний', async ({ page }) => {
        const { row, pick, asks } = await open(page, list);
        let go = () => {};
        const held = new Promise<void>((done) => (go = done));
        await page.route(act.url, async (r) => {
          await held;
          await r.fulfill({ json: { hidden: 1 } });
        });
        const sent = page.waitForRequest(act.url);
        await act.click(page);
        await sent;
        await pick('fast');
        await expect(row('fast')).toBeVisible();
        go();
        await expect.poll(() => asks).toHaveLength(2);
        await painted(page);
        expect(asks).toEqual(['fast', 'fast']);
        await expect(row('fast')).toBeVisible();
        await expect(row('start')).toHaveCount(0);
      });

    if (tick)
      test('отмеченное под прежним фильтром под новым не выбрано', async ({ page }) => {
        const { row, pick, hold } = await open(page, list);
        const told = page.getByRole('main').getByText(tick.told, { exact: true });
        await page.getByRole('checkbox', { name: tick.box(TITLE.start) }).check();
        await expect(told).toBeVisible();
        const release = hold('fast');
        await pick('fast');
        await expect(told).toHaveCount(0);
        await release();
        await expect(row('fast')).toBeVisible();
        await expect(page.getByRole('checkbox', { name: tick.box(TITLE.fast) })).not.toBeChecked();
        await expect(told).toHaveCount(0);
      });
  });
}
