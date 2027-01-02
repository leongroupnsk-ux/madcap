import { randomInt } from 'node:crypto';
import type { Browser, BrowserContext, Locator, Page, Request } from '@playwright/test';
import { expect, signIn, test } from './fixtures';

/**
 * Списки кабинета и админки, когда фильтр меняют быстрее, чем отвечает сервер. Под выбранным фильтром — только его строки и его отказ:
 * ни опоздавший ответ на прежний фильтр, ни прежние строки, ни отмеченное в них сюда не попадают. То же — с городом и составом нового
 * заказа по премиум-заявке и с подсказками города у покупателя. Отказы без спешки — section-errors.spec.ts.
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
  /** Как дойти до списка, если он открывается не сразу со страницей */
  enter?: (page: Page) => Promise<unknown>;
  /** Фильтр в запросе к API: имя параметра и три значения */
  param: string;
  values: Record<Filter, string>;
  pick: (page: Page, value: string) => Promise<unknown>;
  body: (id: string, title: string) => object;
  /** Действие над строкой, после которого список запрашивается заново */
  act?: { url: string; click: (page: Page) => Promise<void> };
  /** Галочка строки и то, что видно, когда отмечена одна */
  tick?: { box: (title: string) => string; told: string };
  /** Поле поиска — у списков, где поиск и фильтр живут в адресе страницы */
  search?: string;
};
const select = (label: string) => (page: Page, value: string) => page.getByLabel(label, { exact: true }).selectOption(value);
const fill = (label: string) => (page: Page, value: string) => page.getByLabel(label, { exact: true }).first().fill(value);
const chip = (names: Record<string, RegExp>) => (page: Page, value: string) => page.getByRole('main').getByRole('button', { name: names[value]! }).click();

const LISTS: Record<string, List> = {
  'заказы поставщика': {
    who: 'supplier', path: '/supplier/orders?status=all', api: /\/api\/supplier\/orders\?/, param: 'status', values: { start: 'all', slow: 'new', fast: 'packed' },
    pick: select('Статус заказов'),
    body: (id, number) => ({ items: [{ id, number, createdAt: DAY, paidAt: DAY, status: 'new', overdue: false, shipBy: null, returnAction: false, items: ['Халат'], goodsTotal: 500_000, deliveryType: 'pvz', address: 'Москва', eta: null, customer: 'Анна', trackNo: null, hasWaybill: true }] }),
    act: { url: '**/api/supplier/orders/*/confirm', click: (page) => page.getByRole('button', { name: 'Подтвердить' }).click() },
    tick: { box: (title) => `Выбрать отправление ${title} для печати`, told: 'Выбрано: 1' },
    search: 'Поиск по номеру или клиенту',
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
    search: 'Поиск',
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
    search: 'Поиск: название, артикул или ссылка на товар',
  },
  'заказы в админке': {
    who: 'admin', path: '/admin/orders', api: /\/api\/admin\/orders\?/, param: 'status', values: { start: '', slow: 'paid', fast: 'cancelled' },
    pick: chip({ paid: /^Оплачены$/, cancelled: /^Отменены$/ }),
    body: (_, number) => [{ number, createdAt: DAY, status: 'paid', paymentStatus: 'succeeded', total: 500_000, customer: 'Анна', email: 'anna@example.ru', shipments: [] }],
  },
  'пользователи в админке': {
    who: 'admin', path: '/admin/users', api: /\/api\/admin\/users\?/, param: 'q', values: { start: '', slow: 'anna', fast: 'boris' },
    pick: (page, value) => page.getByLabel('Поиск').fill(value),
    body: (id, email) => [{ id, email, phone: null, role: 'buyer', createdAt: DAY, lastActiveAt: DAY, orders: 0, blockedAt: DAY, blockReason: 'Причина', suppliers: [], self: false, can: { export: true, block: true, remove: true, resetCode: false } }],
    act: { url: '**/api/admin/users/*/unblock', click: (page) => page.getByRole('button', { name: 'Разблокировать' }).click() },
  },
  'поставщики в админке': {
    who: 'admin', path: '/admin/suppliers', api: /\/api\/admin\/suppliers\?/, param: 'filter', values: { start: '', slow: 'attention', fast: 'paused' },
    pick: chip({ attention: /^Требуют внимания$/, paused: /^Приостановлены$/ }),
    body: (id, legalName) => ({ more: false, items: [{ id, legalName, inn: '7707083893', status: 'active', payoutStatus: 'active', commissionBp: 1000, vatCode: 1, onSale: 1, published: 1, moderation: 0, inWork: 0, overdue: 0, returns: 0 }] }),
  },
  'премиум-заявки': {
    who: 'admin', path: '/admin/premium', api: /\/api\/admin\/premium(\?|$)/, param: 'status', values: { start: 'waiting', slow: 'new', fast: 'done' },
    pick: chip({ new: /^Новая/, done: /^Завершена/ }),
    body: (id, name) => ({ counts: { waiting: 1, new: 1, done: 1 }, unreadTotal: 0, items: [{ id, no: 1, unread: 0, telegramLinked: false, name, phone: '+7 (999) 123-45-67', contact: 'phone', status: 'new', title: 'Капсула', total: 500_000, count: 3, createdAt: DAY }] }),
  },
  'вопросы стилисту': {
    who: 'admin', path: '/admin/stylist', api: /\/api\/admin\/stylist\?/, param: 'status', values: { start: 'open', slow: 'answered', fast: 'open' },
    pick: chip({ answered: /^Отвечены$/, open: /^Ждут ответа$/ }),
    body: (id, name) => [{ id, name, question: 'Какой размер взять?', sharePhotos: false, createdAt: DAY, answeredAt: null }],
  },
  'поиск без результатов: период': {
    who: 'admin', path: '/admin/search', api: /\/api\/admin\/search\/empty\?/, param: 'days', values: { start: '30', slow: '7', fast: '90' },
    pick: (page, value) => page.getByLabel(/^Период/).selectOption(value),
    body: (_, query) => ({ since: DAY, total: 1, items: [{ query, count: 2, firstAt: DAY, lastAt: DAY }] }),
  },
  'поиск без результатов: запрос': {
    who: 'admin', path: '/admin/search', api: /\/api\/admin\/search\/empty\?/, param: 'q', values: { start: '', slow: 'халат', fast: 'пижама' },
    pick: fill('Поиск по запросу'),
    body: (_, query) => ({ since: DAY, total: 1, items: [{ query, count: 2, firstAt: DAY, lastAt: DAY }] }),
  },
  'журнал действий': {
    who: 'admin', path: '/admin/system', api: /\/api\/admin\/system\/audit\?/, param: 'action', values: { start: '', slow: 'order.', fast: 'staff.' },
    enter: (page) => page.getByRole('button', { name: 'Журнал действий' }).click(),
    pick: fill('Действие'),
    body: (id, action) => [{ id, at: DAY, actor: 'anna@example.ru', action, entity: 'order', entityId: id, data: null }],
  },
  'поиск товара для витрины': {
    who: 'admin', path: '/admin/storefront', api: /\/api\/admin\/storefront\/products\?/, param: 'q', values: { start: 'топ', slow: 'халат', fast: 'сабо' },
    enter: (page) => fill('Поиск товара')(page, 'топ'),
    pick: fill('Поиск товара'),
    body: (id, title) => [{ id, title, brand: 'Бренд', image: null, visible: true }],
  },
};

/** Открытый список, у которого ответ на любой фильтр можно придержать или заменить отказом */
async function open(page: Page, list: List) {
  // «Материалы» и вопросы стилисту знают только два фильтра: начальный и последний у них совпадают, различает их порядок запросов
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
  await list.enter?.(page);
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

    const { act, tick, search } = list;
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

    if (search)
      for (const slow of [false, true])
        test(`фильтр, выбранный сразу после ввода в поиск, не сбрасывается${slow ? ', и когда переход по адресу долгий' : ''}`, async ({ page }) => {
          const { row } = await open(page, list);
          // Поиск срабатывает с задержкой. При долгом переходе выбранного фильтра в адресе к этому времени ещё нет
          if (slow)
            await page.route(/[?&]_rsc=/, async (r) => {
              await new Promise((done) => setTimeout(done, 700));
              await r.continue().catch(() => undefined);
            });
          await page.getByLabel(search, { exact: true }).fill('анна');
          await list.pick(page, list.values.fast);
          await expect.poll(() => Object.fromEntries(new URL(page.url()).searchParams), { timeout: 10_000 }).toMatchObject({ q: 'анна', [list.param]: list.values.fast });
          await expect(row('fast')).toBeVisible();
          await expect(page.getByLabel(search, { exact: true })).toHaveValue('анна');
        });

    if (search)
      test('поиск вернули к прежнему слову, пока шёл переход к новому, — в адресе то, что в поле', async ({ page }) => {
        await open(page, list);
        const q = () => new URL(page.url()).searchParams.get('q');
        const field = page.getByLabel(search, { exact: true });
        await field.fill('анна');
        await expect.poll(q).toBe('анна');
        await page.waitForLoadState('networkidle');
        let go = () => {};
        const held = new Promise<void>((done) => (go = done));
        const toBoris = (url: URL) => url.searchParams.has('_rsc') && url.searchParams.get('q') === 'борис';
        // Ответ сервера уже есть, страница его ещё не получила: после go() переход заканчивается сразу
        await page.route(toBoris, async (r) => {
          const response = await r.fetch();
          await held;
          await r.fulfill({ response });
        });
        const sent = page.waitForRequest((r) => toBoris(new URL(r.url())));
        await field.fill('борис');
        await sent;
        await field.fill('анна');
        // Дольше задержки поиска: к этому времени страница уже решила, нужен ли ещё один переход
        await page.waitForTimeout(600);
        const answered = page.waitForResponse((r) => toBoris(new URL(r.url())));
        go();
        await answered;
        await page.waitForTimeout(1000);
        expect(q()).toBe('анна');
      });
  });
}

/** Ответы API на запросы, у каждого из которых есть название: любой можно придержать или заменить отказом */
async function answering(page: Page, url: RegExp, nameOf: (q: Request) => string, answer: (name: string) => unknown) {
  const asks: string[] = [];
  const held = new Map<string, Promise<void>>();
  const broken = new Set<string>();
  await page.route(url, async (r) => {
    const name = nameOf(r.request());
    asks.push(name);
    await held.get(name);
    await r.fulfill(broken.has(name) ? { status: 500, json: { statusCode: 500, message: BROKEN } } : { json: answer(name) });
  });
  const sent = (name: string) => page.waitForRequest((q) => url.test(q.url()) && nameOf(q) === name);
  /** Отпускает возвращённая функция: она ждёт, пока страница получит ответ и перерисуется */
  const hold = (name: string) => {
    let go = () => {};
    held.set(name, new Promise((done) => (go = done)));
    return async () => {
      const answered = page.waitForResponse((a) => url.test(a.url()) && nameOf(a.request()) === name);
      held.delete(name);
      go();
      await (await answered).finished();
      await painted(page);
    };
  };
  return { asks, broken, sent, hold };
}

const CITY = { Москва: { code: 44, city: 'Москва', region: 'Москва', point: 'Арбат, 1' }, Казань: { code: 424, city: 'Казань', region: 'Татарстан', point: 'Баумана, 2' } };
type City = keyof typeof CITY;
/** Тариф разный для каждого города и числа вещей: по цене видно, на какой запрос этот ответ */
const fare = (city: City, things: number) => (city === 'Москва' ? 300 : 500) + things;
const citiesFrom = (start: string) => Object.values(CITY).filter((c) => c.city.startsWith(start));

/** Карточка премиум-заявки с открытой формой «Новый заказ»: в капсуле две вещи одного поставщика */
async function openOrder(page: Page) {
  const thing = (variantId: string, title: string) => ({ slotLabel: 'Верх', variantId, title, brand: 'Бренд', color: 'Белый', size: 'M', snapshotPrice: 100_000, price: 100_000, available: true, stock: 5, supplier: { id: ID.start, name: 'ООО', city: 'Москва' } });
  const lead = {
    id: ID.start, no: 1, name: 'Анна', phone: '+7 (999) 123-45-67', contact: 'phone', status: 'new', managerComment: null, createdAt: DAY, updatedAt: DAY, userEmail: null,
    capsule: { variantNo: 1, title: 'Капсула', size: 'M', total: 200_000, budget: null, items: [] }, answers: {}, workplaces: [], budgetLabel: null, order: null,
    telegram: { available: false, linked: false, linkedAt: null, linkPending: false, linkExpiresAt: null }, whatsappUrl: 'https://wa.me/79991234567', messages: [],
  };
  const draft = { recipient: { name: 'Анна', phone: '+7 (999) 123-45-67', email: 'anna@example.ru' }, account: null, payHours: 24, items: [thing(ID.slow, 'Топ'), thing(ID.fast, 'Брюки')] };
  const cityOf = (code: unknown) => (Object.keys(CITY) as City[]).find((c) => CITY[c].code === Number(code))!;

  /** Запрос узнаём по названию: «тарифы Казань 2», «пункты Казань», «города Каз» */
  const nameOf = (q: Request) => {
    const url = new URL(q.url());
    if (url.pathname.endsWith('/quote')) return `тарифы ${cityOf(q.postDataJSON().cityCode)} ${q.postDataJSON().variantIds.length}`;
    if (url.pathname.endsWith('/points')) return `пункты ${cityOf(url.searchParams.get('cityCode'))}`;
    return `города ${url.searchParams.get('q')}`;
  };
  const answers = (name: string) => {
    const [what, city, things] = name.split(' ') as [string, City, string];
    if (what === 'тарифы') return [{ supplierId: ID.start, options: [{ type: 'pvz', tariffCode: 1, price: fare(city, Number(things)) * 100, periodMin: 2, periodMax: 3 }] }];
    if (what === 'пункты') return [{ code: `${CITY[city].code}-1`, name: 'Пункт', address: CITY[city].point }];
    return citiesFrom(city);
  };
  const { asks, broken, sent, hold } = await answering(page, /\/api\/(admin\/premium\/[^/]+\/quote|delivery\/(points|cities)\?)/, nameOf, answers);
  await page.route(`**/api/admin/premium/${ID.start}`, (r) => r.fulfill({ json: lead }));
  await page.route('**/order-draft', (r) => r.fulfill({ json: draft }));
  await page.context().addCookies(sessions.admin!);
  await page.goto(`/admin/premium/${ID.start}`);
  await page.getByRole('button', { name: 'Создать заказ' }).click();
  const form = page.getByRole('region', { name: 'Новый заказ по заявке' });
  await expect(form.getByLabel('Город доставки')).toBeVisible();

  const cities = form.getByRole('list', { name: 'Подходящие города' });
  /** Набрать три буквы города и выбрать его из подсказок */
  const choose = async (city: City) => {
    await form.getByLabel('Город доставки').fill(city.slice(0, 3));
    await cities.getByRole('button', { name: city }).click();
    await expect(form.getByText(`Код СДЭК ${CITY[city].code}`)).toBeVisible();
  };
  const price = (city: City, things: number) => form.getByRole('radio', { name: `Пункт выдачи СДЭК · ${fare(city, things)} ₽` });
  /** Список пунктов выдачи — единственный в форме */
  const pvz = form.getByRole('combobox');
  const point = (city: City) => pvz.getByRole('option', { name: CITY[city].point });
  return { form, cities, choose, sent, hold, broken, asks, price, pvz, point, create: form.getByRole('button', { name: 'Создать заказ и отправить ссылку' }) };
}

test.describe('новый заказ по премиум-заявке', () => {
  for (const late of ['ответ', 'отказ'] as const)
    test(`город сменили: опоздавший ${late} СДЭК про прежний город не ложится поверх нового`, async ({ page }) => {
      const { form, choose, sent, hold, broken, price, point } = await openOrder(page);
      if (late === 'отказ') ['тарифы Москва 2', 'пункты Москва'].forEach((name) => broken.add(name));
      const release = [hold('тарифы Москва 2'), hold('пункты Москва')];
      const asked = [sent('тарифы Москва 2'), sent('пункты Москва')];
      await choose('Москва');
      await Promise.all(asked);
      await choose('Казань');
      await expect(price('Казань', 2)).toBeVisible();
      await expect(point('Казань')).toHaveCount(1);
      for (const go of release) await go();
      await expect(price('Казань', 2)).toBeVisible();
      await expect(price('Москва', 2)).toHaveCount(0);
      await expect(point('Казань')).toHaveCount(1);
      await expect(point('Москва')).toHaveCount(0);
      await expect(form.getByText('доставка 502 ₽')).toBeVisible();
      await expect(alert(page)).toHaveCount(0);
    });

  test('состав сменили: опоздавшие тарифы на прежний не ложатся поверх новых', async ({ page }) => {
    const { form, choose, sent, hold, price } = await openOrder(page);
    await choose('Казань');
    await expect(price('Казань', 2)).toBeVisible();
    const release = hold('тарифы Казань 1');
    const asked = sent('тарифы Казань 1');
    await form.getByRole('checkbox', { name: /^Брюки/ }).uncheck();
    await asked;
    const again = sent('тарифы Казань 2');
    await form.getByRole('checkbox', { name: /^Брюки/ }).check();
    await again;
    await expect(price('Казань', 2)).toBeVisible();
    await release();
    await expect(price('Казань', 2)).toBeVisible();
    await expect(price('Казань', 1)).toHaveCount(0);
  });

  test('пока новый состав считается, прежних тарифов нет и заказ не создать; выбранный пункт остаётся', async ({ page }) => {
    const { form, choose, hold, price, pvz, create } = await openOrder(page);
    await choose('Москва');
    await pvz.selectOption('44-1');
    await expect(create).toBeEnabled();
    const release = hold('тарифы Москва 1');
    await form.getByRole('checkbox', { name: /^Брюки/ }).uncheck();
    await expect(form.getByText('Рассчитываем доставку…')).toBeVisible();
    await expect(price('Москва', 2)).toHaveCount(0);
    await expect(create).toBeDisabled();
    await release();
    await expect(price('Москва', 1)).toBeVisible();
    await expect(form.getByText('Рассчитываем доставку…')).toHaveCount(0);
    await expect(pvz).toHaveValue('44-1');
    await expect(create).toBeEnabled();
  });

  test('город сменили: пунктов прежнего в списке нет, и выбранный там в заказ не уходит', async ({ page }) => {
    const { choose, hold, price, pvz, point, create } = await openOrder(page);
    await choose('Москва');
    await pvz.selectOption('44-1');
    const release = hold('пункты Казань');
    await choose('Казань');
    await expect(price('Казань', 2)).toBeVisible();
    await expect(point('Москва')).toHaveCount(0);
    await release();
    await expect(point('Казань')).toHaveCount(1);
    await expect(pvz).toHaveValue('');
    await page.route('**/api/admin/premium/*/order', (r) => r.fulfill({ status: 400, json: { statusCode: 400, message: 'Выберите пункт выдачи' } }));
    const order = page.waitForRequest('**/api/admin/premium/*/order');
    await create.click();
    expect((await order).postDataJSON().delivery[ID.start]).toMatchObject({ cityCode: 424, pvzCode: '' });
    await expect(alert(page)).toContainText('Выберите пункт выдачи');
  });

  test('опоздавшие подсказки городов не заменяют нужные и не открываются, когда город уже выбран', async ({ page }) => {
    const { form, cities, sent, hold } = await openOrder(page);
    const typed = async (text: string) => {
      const asked = sent(`города ${text}`);
      await form.getByLabel('Город доставки').fill(text);
      await asked;
    };
    for (const picked of [false, true]) {
      const release = hold('города Мос');
      await typed('Мос');
      await typed('Каз');
      await expect(cities.getByRole('button')).toHaveText([/Казань/]);
      if (picked) {
        await cities.getByRole('button').click();
        await expect(cities).toHaveCount(0);
      }
      await release();
      if (picked) await expect(cities).toHaveCount(0);
      else await expect(cities.getByRole('button')).toHaveText([/Казань/]);
    }
  });

  test('отказ СДЭК — только под своим городом, «Повторить» держит фокус и спрашивает то, что не загрузилось', async ({ page }) => {
    const { choose, hold, broken, asks, price, point } = await openOrder(page);
    const retry = async (name: string, filter: string) => {
      const before = asks.length;
      broken.delete(name);
      const release = hold(name);
      await alert(page).filter({ hasText: filter }).getByRole('button', { name: 'Повторить' }).click();
      await expect(alert(page).getByRole('button', { name: 'Загружаем…' })).toBeFocused();
      await release();
      await expect(alert(page)).toHaveCount(0);
      expect(asks.slice(before)).toEqual([name]);
    };
    broken.add('тарифы Москва 2');
    await choose('Москва');
    await expect(alert(page)).toContainText(BROKEN);
    await choose('Казань');
    await expect(price('Казань', 2)).toBeVisible();
    await expect(alert(page)).toHaveCount(0);
    await choose('Москва');
    await expect(alert(page)).toContainText(BROKEN);
    await retry('тарифы Москва 2', BROKEN);
    await expect(price('Москва', 2)).toBeVisible();

    broken.add('пункты Казань');
    await choose('Казань');
    await expect(alert(page)).toContainText('список пунктов не загрузился');
    await retry('пункты Казань', 'список пунктов не загрузился');
    await expect(point('Казань')).toHaveCount(1);
  });
});

const PRODUCT = '/product/kostyum-hirurg-1';
async function checkout(page: Page, delivery: RegExp) {
  await signIn(page);
  await page.goto(PRODUCT);
  await page.getByRole('button', { name: 'Добавить в корзину' }).click();
  await expect(page.getByRole('link', { name: /Добавлено в корзину/ })).toBeVisible();
  await page.goto('/checkout');
  await page.getByRole('button', { name: delivery }).click();
}
/** Поля города у покупателя: как до них дойти и что видно, когда город выбран */
const CITY_FIELDS: Record<string, { open: (page: Page) => Promise<Locator>; picked: (page: Page) => Promise<unknown> }> = {
  'на странице товара': {
    open: async (page) => {
      await page.goto(PRODUCT);
      await page.getByRole('button', { name: /^Город доставки: / }).click();
      return page.getByLabel('Город доставки', { exact: true });
    },
    picked: (page) => expect(page.getByRole('button', { name: 'Город доставки: Казань. Изменить' })).toBeVisible(),
  },
  'в адресе курьеру': {
    open: async (page) => {
      await checkout(page, /^Курьер СДЭК · \d/);
      return page.getByRole('dialog', { name: 'Адрес доставки' }).getByLabel('Город', { exact: true });
    },
    picked: (page) => expect(page.getByRole('dialog', { name: 'Адрес доставки' }).getByLabel('Город', { exact: true })).toHaveValue('Казань'),
  },
  'в пунктах выдачи': {
    open: async (page) => {
      await checkout(page, /^Пункт выдачи СДЭК · \d/);
      const shops = page.getByRole('dialog', { name: 'Пункты выдачи' });
      await shops.getByRole('button', { name: /^Город: / }).click();
      return shops.getByLabel('Город', { exact: true });
    },
    picked: (page) => expect(page.getByRole('button', { name: 'Город: Казань. Изменить' })).toBeVisible(),
  },
};

for (const [name, place] of Object.entries(CITY_FIELDS))
  test.describe(`подсказки города ${name}`, () => {
    const start = async (page: Page) => {
      const cities = await answering(page, /\/api\/delivery\/cities\?/, (q) => new URL(q.url()).searchParams.get('q')!, citiesFrom);
      const field = await place.open(page);
      const type = async (text: string) => {
        const asked = cities.sent(text);
        await field.fill(text);
        await asked;
      };
      return { ...cities, field, type, options: field.locator('..').getByRole('option') };
    };

    for (const late of ['ответ', 'отказ'] as const)
      test(`опоздавший ${late} на прежние буквы не заменяет нужные подсказки`, async ({ page }) => {
        const { type, hold, broken, options } = await start(page);
        if (late === 'отказ') broken.add('Мос');
        const release = hold('Мос');
        await type('Мос');
        await type('Каз');
        await expect(options).toHaveText([/Казань/]);
        await release();
        await expect(options).toHaveText([/Казань/]);
        await expect(page.getByText('СДЭК не ответил')).toHaveCount(0);
      });

    test('город выбран — опоздавший ответ подсказки не открывает', async ({ page }) => {
      const { type, hold, options } = await start(page);
      const release = hold('Мос');
      await type('Мос');
      await type('Каз');
      await options.click();
      await place.picked(page);
      await release();
      await expect(options).toHaveCount(0);
      await place.picked(page);
    });

    test('набирают новый город — прежних подсказок под ним нет, и Enter их не выбирает', async ({ page }) => {
      const { field, type, hold, options } = await start(page);
      await type('Мос');
      await expect(options).toHaveText([/Москва/]);
      const release = hold('Каз');
      await type('Каз');
      await expect(options).toHaveCount(0);
      await field.press('Enter');
      await expect(field).toHaveValue('Каз');
      await release();
      await expect(options).toHaveText([/Казань/]);
      await options.click();
      await place.picked(page);
    });
  });
