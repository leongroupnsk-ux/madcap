import type { Page } from '@playwright/test';
import { audit, expect, expectNoHorizontalScroll, newPassword, register, test, uniqueEmail } from './fixtures';

/** Анкета: цвет формы, ошибки полей и судьба ответов, когда сервер не отвечает, сессия закончилась или в аккаунте уже есть анкета. */

const DRAFT = 'quiz-draft-v1';
const next = (page: Page) => page.getByRole('button', { name: 'Далее →' }).click();
const banner = (page: Page) => page.getByRole('alert').filter({ hasText: /Не получилось связаться|Сессия закончилась/ });
const stored = (page: Page) => page.evaluate((key) => localStorage.getItem(key), DRAFT);

/** Полная анкета; специальность — первая из справочника стенда */
async function answers(page: Page) {
  const dict = (await call(page, 'GET', '/dictionaries')).data as { specialtyGroups: { specialties: { id: string }[] }[] };
  const specialtyIds = [dict.specialtyGroups.flatMap((g) => g.specialties)[0].id];
  return { gender: 'female', name: 'Анна', age: 30, heightCm: 168, weightKg: 60, sizeTop: 'M', sizeBottom: 'M', dressCode: 'free', specialtyIds, budgetRange: 'gt25' };
}

/** Ответы гостя, как их записывает анкета: проходить шесть шагов в каждом сценарии незачем */
const guestDraft = (page: Page, a: object) => page.evaluate(([key, value]) => localStorage.setItem(key, value), [DRAFT, JSON.stringify({ v: 1, owner: null, savedAt: Date.now(), answers: a })]);

/** Запрос к API от имени открытой страницы */
const call = (page: Page, method: 'GET' | 'PUT', path = '/me/profile', body?: object) =>
  page.evaluate(
    async ([m, url, b]) => {
      const res = await fetch(url!, { method: m, headers: { 'Content-Type': 'application/json' }, body: b });
      return { status: res.status, data: await res.json() };
    },
    [method, `/api${path}`, body && JSON.stringify(body)],
  );

/** Сбой профиля в API, пока on; остальные запросы идут на стенд */
async function breakProfile(page: Page, method: 'GET' | 'PUT') {
  const state = { on: true };
  await page.route('**/api/me/profile', (route) =>
    state.on && route.request().method() === method ? route.fulfill({ status: 500, json: { message: 'Внутренняя ошибка' } }) : route.fallback(),
  );
  return state;
}

async function signUp(page: Page) {
  const [email, password] = [uniqueEmail(), newPassword()];
  await page.goto('/register?next=/quiz/1');
  await register(page, email, password);
  await expect(page).toHaveURL(/\/quiz\/1$/);
  await expect(page.getByLabel('Имя')).toBeVisible();
  return { email, password };
}

test('шаг «Цвет формы»: проверка, клавиатура, цвета клиники в сводке', async ({ page }) => {
  await page.goto('/quiz/3');
  await expect(page.getByRole('heading', { level: 1, name: 'Цвет формы' })).toBeVisible();
  const free = page.getByRole('radio', { name: 'Выбираю свободно' });
  const clinic = page.getByRole('radio', { name: 'Цвет задаёт клиника' });
  const white = page.getByRole('checkbox', { name: 'Белый' });

  // Без ответа дальше не пускает и ставит на вопрос
  await next(page);
  await expect(page.getByText('Выберите вариант')).toBeVisible();
  await expect(free).toBeFocused();
  await expect(page.getByRole('radiogroup', { name: 'Кто выбирает цвет?' })).toHaveAttribute('aria-invalid', 'true');

  // Стрелка выбирает второй вариант, цветов ещё нет — снова не пускает
  await page.keyboard.press('ArrowDown');
  await expect(clinic).toBeChecked();
  await expect(page.getByText('Верх и низ подберём только в этих цветах')).toBeVisible();
  await next(page);
  await expect(page.getByText('Отметьте хотя бы один цвет')).toBeVisible();
  await white.focus();
  await page.keyboard.press('Space');
  await expect(white).toBeChecked();
  await expect(page.getByText('Отметьте хотя бы один цвет')).toBeHidden();
  await audit(page);

  // Возврат к «свободно» забывает цвета
  await free.check();
  await expect(white).toBeHidden();
  await clinic.check();
  await expect(white).not.toBeChecked();
  await white.check();
  await page.getByRole('checkbox', { name: 'Голубой' }).check();
  await next(page);
  await expect(page).toHaveURL(/\/quiz\/4$/);
  await page.goto('/quiz/review');
  await expect(page.getByText(/^Задаёт клиника: (белый, голубой|голубой, белый)$/)).toBeVisible();
});

test('шаг «Цвет формы»: «Пропустить» не сохраняет начатый ответ, цветотип остаётся', async ({ page }) => {
  await page.goto('/quiz/3');
  await page.getByRole('radio', { name: 'Цвет задаёт клиника' }).check();
  await page.getByRole('group', { name: 'Тон кожи' }).getByRole('button', { name: 'Тёплый' }).click();
  await page.getByRole('group', { name: 'Цвет волос' }).getByRole('button', { name: 'Тёмные' }).click();
  await page.getByRole('button', { name: 'Пропустить' }).click();
  await expect(page).toHaveURL(/\/quiz\/4$/);
  await page.goto('/quiz/review');
  await expect(page.getByText('Не указан', { exact: true })).toBeVisible();
  await expect(page.getByText('Осень')).toBeVisible();
});

test.describe('на телефоне', () => {
  test.use({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });

  test('цвета клиники помещаются в 360 px', async ({ page }) => {
    await page.goto('/quiz/3');
    await page.getByRole('radio', { name: 'Цвет задаёт клиника' }).check();
    await expect(page.getByRole('checkbox', { name: 'Белый' })).toBeVisible();
    await expectNoHorizontalScroll(page);
  });
});

test('шаг 2: неверный вес виден у поля, фокус встаёт на него', async ({ page }) => {
  await page.goto('/quiz/2');
  await page.getByLabel('Рост, см').fill('168');
  await page.getByLabel('Вес, кг').fill('20');
  await page.getByLabel('Размер верха').selectOption('M');
  await next(page);
  const weight = page.getByLabel('Вес, кг');
  await expect(weight).toBeFocused();
  await expect(weight).toHaveAttribute('aria-invalid', 'true');
  await expect(weight).toHaveAccessibleDescription('Вес от 35 кг');
  await expect(page).toHaveURL(/\/quiz\/2$/);
  await weight.fill('60');
  await next(page);
  await expect(page).toHaveURL(/\/quiz\/3$/);
});

test('ответы гостя не пропадают, если перенос в аккаунт не удался', async ({ page }) => {
  await page.goto('/quiz/1');
  await guestDraft(page, await answers(page));
  await page.goto('/quiz/review');
  await expect(page.getByText('Анна · Женский · 30 лет')).toBeVisible();

  const failure = await breakProfile(page, 'PUT');
  await page.getByRole('button', { name: 'Создать аккаунт и профиль →' }).click();
  await expect(page).toHaveURL(/\/register\?next=/);
  await register(page, uniqueEmail(), newPassword());
  await expect(page).toHaveURL(/\/quiz\/review$/);
  await expect(banner(page)).toBeVisible();
  await expect(page.getByText('Анна · Женский · 30 лет')).toBeVisible();
  expect(await stored(page)).toContain('Анна');

  // Закрыли и открыли снова, сервер всё ещё не принимает — ответы на месте
  await page.reload();
  await expect(banner(page)).toBeVisible();
  await expect(page.getByText('Анна · Женский · 30 лет')).toBeVisible();

  failure.on = false;
  await banner(page).getByRole('button', { name: 'Повторить' }).click();
  await expect(banner(page)).toBeHidden();
  await expect.poll(() => stored(page)).toBeNull();
  expect((await call(page, 'GET')).data).toMatchObject({ name: 'Анна', heightCm: 168, dressCode: 'free' });
  await page.getByRole('button', { name: 'Создать мой профиль →' }).click();
  await expect(page.getByRole('heading', { name: 'Ваш персональный профиль готов' })).toBeVisible();
});

test('неверное поле не держит остальные ответы: показано, на каком шаге его исправить', async ({ page }) => {
  await signUp(page);
  await guestDraft(page, { name: 'Анна', heightCm: 168, sizeTop: 'M', weightKg: 20 });
  await page.goto('/quiz/1');
  await expect(page.getByLabel('Имя')).toHaveValue('Анна');
  expect((await call(page, 'GET')).data).toMatchObject({ name: 'Анна', heightCm: 168, weightKg: null });
  await page.getByRole('link', { name: 'Проверьте вес — шаг 2' }).click();
  await expect(page).toHaveURL(/\/quiz\/2$/);
  const weight = page.getByLabel('Вес, кг');
  await expect(weight).toHaveAccessibleDescription('Вес от 35 кг');
  await weight.fill('60');
  await next(page);
  await expect(page).toHaveURL(/\/quiz\/3$/);
  expect((await call(page, 'GET')).data).toMatchObject({ weightKg: 60 });
});

test('готовая анкета аккаунта не перезаписывается ответами гостя без вопроса', async ({ page }) => {
  await signUp(page);
  expect((await call(page, 'PUT', '/me/profile', { ...(await answers(page)), complete: true })).status).toBe(200);
  const question = page.getByRole('region', { name: 'В аккаунте уже есть анкета' });
  const height = page.getByLabel('Рост, см');
  const sent: string[] = [];
  page.on('request', (r) => r.method() === 'PUT' && r.url().endsWith('/api/me/profile') && sent.push(r.postData() ?? ''));

  await guestDraft(page, { heightCm: 182, sizeTop: 'M' });
  await page.goto('/quiz/2');
  await expect(question).toBeVisible();
  // Показано только отличие: размер верха совпал
  await expect(question.getByRole('listitem')).toHaveText(['Рост: в аккаунте 168, на устройстве 182']);
  await audit(page);
  expect(sent).toEqual([]);
  await question.getByRole('button', { name: 'Оставить прежние' }).click();
  await expect(height).toHaveValue('168');
  expect(sent).toEqual([]);
  expect(await stored(page)).toBeNull();

  await guestDraft(page, { heightCm: 182 });
  await page.reload();
  await question.getByRole('button', { name: 'Взять новые ответы' }).click();
  await expect(height).toHaveValue('182');
  await expect.poll(async () => (await call(page, 'GET')).data.heightCm).toBe(182);
});

test('сервер не ответил при открытии: шаг на месте, есть повтор, регистрацию не предлагаем', async ({ page }) => {
  const failure = await breakProfile(page, 'GET');
  await page.goto('/quiz/2');
  await expect(banner(page)).toContainText('Не получилось связаться с сервером');
  // Ничего ещё не введено — и обещать, что ответы сохранены, нечего
  await expect(banner(page)).not.toContainText('сохранены');
  await page.getByLabel('Рост, см').fill('171');

  await page.goto('/quiz/review');
  await expect(banner(page)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Всё выглядит верно?' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Создать аккаунт/ })).toHaveCount(0);

  await page.goto('/quiz/2');
  await page.getByLabel('Рост, см').fill('171');
  await page.getByLabel('Размер верха').selectOption('M');
  // «Сохранить и выйти» честно говорит, что в аккаунт ничего не попало
  await page.getByRole('button', { name: 'Сохранить и выйти' }).click();
  await expect(banner(page)).toContainText('В аккаунт сохранилось не всё');
  await expect(banner(page)).toContainText('Ответы сохранены на этом устройстве');
  await expect(page).toHaveURL(/\/quiz\/2$/);
  failure.on = false;
  await banner(page).getByRole('button', { name: 'Повторить' }).click();
  await expect(banner(page)).toBeHidden();
  await expect(page.getByText('В аккаунт сохранилось не всё')).toBeHidden();
  await expect(page.getByLabel('Рост, см')).toHaveValue('171');
  await next(page);
  await expect(page).toHaveURL(/\/quiz\/3$/);
});

test('сессия закончилась: ответы ждут входа, а гостю не видны', async ({ page, context }) => {
  const { email, password } = await signUp(page);
  await page.goto('/quiz/2');
  await page.getByLabel('Рост, см').fill('171');
  await page.getByLabel('Размер верха').selectOption('M');
  await context.clearCookies();
  await next(page);
  await expect(banner(page)).toContainText('Сессия закончилась');
  await expect(page.getByLabel('Рост, см')).toHaveValue('171');

  await page.reload();
  await expect(banner(page)).toContainText('Сессия закончилась');
  await expect(page.getByLabel('Рост, см')).toHaveValue('');
  await banner(page).getByRole('link', { name: 'Войти' }).click();
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page).toHaveURL(/\/quiz\/2$/);
  await expect(page.getByLabel('Рост, см')).toHaveValue('171');
  await expect.poll(async () => (await call(page, 'GET')).data.heightCm).toBe(171);
});

test('выход из аккаунта стирает ответы и выбор капсулы в браузере', async ({ page }) => {
  await signUp(page);
  await page.goto('/account');
  const keys = ['quiz-draft-v1', 'premium-quiz-v1', 'premium-capsule-v1', 'premium-capsule-v2', 'quiz-owner', 'capsule-variant', 'quiz-draft-v1-own', 'premium-quiz-v1-own'];
  await page.evaluate((list) => list.forEach((k) => localStorage.setItem(k, '{}')), keys);
  await page.getByRole('button', { name: 'Выйти' }).click();
  await expect(page).toHaveURL(/\/$/);
  expect(await page.evaluate((list) => list.filter((k) => localStorage.getItem(k) !== null), keys)).toEqual([]);
});

test('«Назад» не теряет введённое, а новый шаг назван во вкладке и получает фокус', async ({ page }) => {
  await page.goto('/quiz/2');
  await page.getByLabel('Рост, см').fill('171');
  await page.getByLabel('Вес, кг').fill('20');
  await page.getByRole('button', { name: '← Назад' }).click();
  await expect(page).toHaveURL(/\/quiz\/1$/);
  await expect(page.getByRole('heading', { name: 'Для кого подбираем?' })).toBeFocused();
  await expect(page).toHaveTitle(/Шаг 1 из 6: для кого/);
  await page.getByRole('group', { name: 'Для кого подбираем' }).getByRole('button', { name: 'Женский' }).click();
  await page.getByLabel('Имя').fill('Анна');
  await page.getByLabel('Возраст').fill('30');
  await next(page);
  await expect(page).toHaveURL(/\/quiz\/2$/);
  await expect(page.getByRole('heading', { name: 'Ваши параметры' })).toBeFocused();
  // Верное сохранилось, заведомо неверный вес — нет
  await expect(page.getByLabel('Рост, см')).toHaveValue('171');
  await expect(page.getByLabel('Вес, кг')).toHaveValue('');
});

test('нет интернета: «Далее» не уводит со страницы, ответы на месте', async ({ page, context }) => {
  await page.goto('/quiz/2');
  await page.getByLabel('Рост, см').fill('171');
  await page.getByLabel('Размер верха').selectOption('M');
  await context.setOffline(true);
  await next(page);
  await expect(banner(page)).toContainText('Не получилось связаться с сервером. Ответы сохранены на этом устройстве');
  await page.getByRole('button', { name: '← Назад' }).click();
  await expect(page).toHaveURL(/\/quiz\/2$/);
  await context.setOffline(false);
  await banner(page).getByRole('button', { name: 'Повторить' }).click();
  await expect(banner(page)).toBeHidden();
  await next(page);
  await expect(page).toHaveURL(/\/quiz\/3$/);
});

test('два человека за одним компьютером: ответы не смешиваются и не пропадают', async ({ page, context }) => {
  const first = await signUp(page);
  expect((await call(page, 'PUT', '/me/profile', { ...(await answers(page)), complete: true })).status).toBe(200);
  // У первого не сохранился вес, и сессия закончилась
  await page.goto('/quiz/2');
  await page.getByLabel('Вес, кг').fill('61');
  await context.clearCookies();
  await next(page);
  await expect(banner(page)).toContainText('Сессия закончилась');

  // Второй проходит анкету в том же браузере и регистрируется
  await page.goto('/quiz/1');
  await page.getByRole('group', { name: 'Для кого подбираем' }).getByRole('button', { name: 'Мужской' }).click();
  await page.getByLabel('Имя').fill('Борис');
  await page.getByLabel('Возраст').fill('45');
  await page.getByRole('button', { name: 'Далее →' }).click();
  await page.goto('/quiz/1');
  await expect(page.getByLabel('Имя')).toHaveValue('Борис');
  const kept = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));

  // Вернулся первый: его вес досылается, а о чужих ответах спрашиваем
  await page.goto('/login?next=/quiz/2');
  await page.getByLabel('Email').fill(first.email);
  await page.getByLabel('Пароль', { exact: true }).fill(first.password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  const question = page.getByRole('region', { name: 'В аккаунте уже есть анкета' });
  await expect(question).toBeVisible();
  expect((await call(page, 'GET')).data).toMatchObject({ name: 'Анна', age: 30, weightKg: 61 });
  await question.getByRole('button', { name: 'Оставить прежние' }).click();
  await expect(page.getByLabel('Вес, кг')).toHaveValue('61');

  // Другой исход: регистрируется второй — его ответы переносятся, а вес первого к нему не попадает
  await context.clearCookies();
  await page.goto('/register?next=/quiz/1');
  await page.evaluate((all) => {
    localStorage.clear();
    for (const [k, v] of Object.entries(all)) localStorage.setItem(k, v as string);
  }, kept);
  await register(page, uniqueEmail(), newPassword());
  await expect(page.getByLabel('Имя')).toHaveValue('Борис');
  await expect.poll(async () => (await call(page, 'GET')).data).toMatchObject({ name: 'Борис', age: 45, weightKg: null });
  expect(await page.evaluate(() => localStorage.getItem('quiz-draft-v1-own'))).toBeNull();
});

test('анкета не закончена, а за компьютером побывал другой человек: чужие ответы без вопроса не берём', async ({ page, context }) => {
  const first = await signUp(page);
  expect((await call(page, 'PUT', '/me/profile', { gender: 'female', name: 'Анна', age: 30 })).status).toBe(200);
  await page.reload();
  await expect(page.getByLabel('Имя')).toHaveValue('Анна');
  await context.clearCookies();
  await guestDraft(page, { gender: 'male', name: 'Борис', age: 45 });
  await page.goto('/login?next=/quiz/1');
  await page.getByLabel('Email').fill(first.email);
  await page.getByLabel('Пароль', { exact: true }).fill(first.password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  const question = page.getByRole('region', { name: 'В аккаунте уже есть анкета' });
  await expect(question.getByRole('listitem')).toHaveCount(3);
  expect((await call(page, 'GET')).data).toMatchObject({ gender: 'female', name: 'Анна', age: 30 });
  await question.getByRole('button', { name: 'Оставить прежние' }).click();
  await expect(page.getByLabel('Имя')).toHaveValue('Анна');
});

test('отложенные ответы не дошли и после входа: ждут следующей попытки', async ({ page }) => {
  await signUp(page);
  const owner = await page.evaluate(() => localStorage.getItem('quiz-owner'));
  await page.evaluate(
    ([id]) => {
      const draft = (answers: object, by: string | null) => JSON.stringify({ v: 1, owner: by, savedAt: Date.now(), answers });
      localStorage.setItem('quiz-draft-v1-own', draft({ heightCm: 168, weightKg: 61 }, id));
      localStorage.setItem('quiz-draft-v1', draft({ sizeTop: 'M' }, null));
    },
    [owner],
  );
  const failure = await breakProfile(page, 'PUT');
  await page.goto('/quiz/2');
  await expect(banner(page)).toBeVisible();
  failure.on = false;
  await banner(page).getByRole('button', { name: 'Повторить' }).click();
  await expect(banner(page)).toBeHidden();
  await expect.poll(async () => (await call(page, 'GET')).data).toMatchObject({ heightCm: 168, weightKg: 61, sizeTop: 'M' });
  await expect(page.getByLabel('Вес, кг')).toHaveValue('61');
});

test('«Сохранить и выйти» досылает ответы прошлых шагов, а если не вышло — остаётся на месте', async ({ page }) => {
  await signUp(page);
  const failure = await breakProfile(page, 'PUT');
  await page.goto('/quiz/2');
  await page.getByLabel('Рост, см').fill('171');
  await page.getByLabel('Размер верха').selectOption('M');
  await next(page);
  await expect(page).toHaveURL(/\/quiz\/3$/);
  await expect(banner(page)).toBeVisible();
  await page.getByRole('button', { name: 'Сохранить и выйти' }).click();
  await expect(banner(page)).toContainText('В аккаунт сохранилось не всё');
  failure.on = false;
  await page.getByRole('button', { name: 'Сохранить и выйти' }).click();
  await expect(page).toHaveURL(/\/account$/);
  expect((await call(page, 'GET')).data).toMatchObject({ heightCm: 171, sizeTop: 'M' });
});

test('«Назад» во время долгого «Далее»: запоздалый ответ никуда не переводит', async ({ page }) => {
  await signUp(page);
  await page.goto('/quiz/2');
  await page.getByLabel('Рост, см').fill('171');
  await page.getByLabel('Размер верха').selectOption('M');
  let answered = 0;
  await page.route('**/api/me/profile', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    await new Promise((r) => setTimeout(r, 1200));
    await route.fallback();
    answered++;
  });
  await next(page);
  await page.getByRole('button', { name: '← Назад' }).click();
  await expect(page).toHaveURL(/\/quiz\/1$/);
  await expect.poll(() => answered).toBeGreaterThan(0);
  await page.waitForTimeout(700);
  await expect(page).toHaveURL(/\/quiz\/1$/);
  await expect.poll(async () => (await call(page, 'GET')).data.heightCm).toBe(171);

  // По логотипу: главная грузится дольше, чем отвечает сервер, и шаг всё это время ещё открыт
  await page.goto('/quiz/2');
  await page.getByLabel('Рост, см').fill('172');
  await page.route((url) => url.pathname === '/' && url.searchParams.has('_rsc'), async (route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.fallback();
  });
  answered = 0;
  await next(page);
  await page.getByRole('link', { name: 'МедКапсула — на главную' }).click();
  await expect.poll(() => answered).toBeGreaterThan(0);
  await expect(page).toHaveURL((url) => url.pathname === '/');
  await page.waitForTimeout(500);
  await expect(page).toHaveURL((url) => url.pathname === '/');
});

test('«Оставить прежние» после «Повторить»: на шаге снова ответ из аккаунта, а не введённый', async ({ page }) => {
  await signUp(page);
  expect((await call(page, 'PUT', '/me/profile', { ...(await answers(page)), complete: true })).status).toBe(200);
  await page.evaluate(() => localStorage.removeItem('quiz-owner'));
  const failure = await breakProfile(page, 'GET');
  await page.goto('/quiz/2');
  await page.getByLabel('Рост, см').fill('182');
  await page.getByLabel('Размер верха').selectOption('M');
  await page.getByRole('button', { name: 'Сохранить и выйти' }).click();
  await expect(banner(page)).toContainText('В аккаунт сохранилось не всё');
  failure.on = false;
  await banner(page).getByRole('button', { name: 'Повторить' }).click();
  await page.getByRole('region', { name: 'В аккаунте уже есть анкета' }).getByRole('button', { name: 'Оставить прежние' }).click();
  await expect(page.getByLabel('Рост, см')).toHaveValue('168');
  await next(page);
  await expect(page).toHaveURL(/\/quiz\/3$/);
  expect((await call(page, 'GET')).data.heightCm).toBe(168);
});

test('цвет клиники поменяли на другом устройстве: «Оставить как в аккаунте» его не стирает', async ({ page }) => {
  await signUp(page);
  const { colors } = (await call(page, 'GET', '/dictionaries')).data as { colors: { id: string; name: string }[] };
  const [before, now] = colors;
  expect((await call(page, 'PUT', '/me/profile', { ...(await answers(page)), dressCode: 'clinic', dressColorIds: [now.id], complete: true })).status).toBe(200);
  await page.evaluate(
    ([key, was]) => localStorage.setItem(key, JSON.stringify({ v: 1, owner: localStorage.getItem('quiz-owner'), savedAt: Date.now(), answers: { dressCode: 'free', dressColorIds: [] }, was: { dressCode: 'clinic', dressColorIds: [was] } })),
    [DRAFT, before.id],
  );
  await page.goto('/quiz/3');
  const question = page.getByRole('region', { name: 'В аккаунте другие ответы' });
  await expect(question.getByRole('listitem')).toHaveCount(2);
  await question.getByRole('button', { name: 'Оставить как в аккаунте' }).click();
  await expect(question).toBeHidden();
  expect((await call(page, 'GET')).data).toMatchObject({ dressCode: 'clinic', dressColorIds: [now.id] });
});

test('проверка ответов: свой заголовок вкладки, фокус на заголовке страницы', async ({ page }) => {
  await page.goto('/quiz/6');
  await page.getByRole('button', { name: 'Продолжить →' }).click();
  await expect(page).toHaveURL(/\/quiz\/review$/);
  await expect(page.getByRole('heading', { name: 'Всё выглядит верно?' })).toBeFocused();
  await expect(page).toHaveTitle(/Проверка ответов/);
});

test('премиум-капсула после конца сессии зовёт войти, а не проходить анкету заново', async ({ page, context }) => {
  await signUp(page);
  await context.clearCookies();
  await page.goto('/premium/capsule');
  await expect(page.getByRole('heading', { name: 'Сессия закончилась' })).toBeVisible();
  await audit(page);
  await expect(page.getByRole('link', { name: /войти/ })).toHaveAttribute('href', '/login?next=/premium/capsule');
});

test('ответ не сохранился, а потом его изменили с другого устройства: старый молча не возвращается', async ({ page }) => {
  await signUp(page);
  expect((await call(page, 'PUT', '/me/profile', { ...(await answers(page)), complete: true })).status).toBe(200);
  await page.goto('/quiz/2');
  const failure = await breakProfile(page, 'PUT');
  await page.getByLabel('Вес, кг').fill('61');
  await page.getByLabel('Рост, см').fill('169');
  await next(page);
  await expect(page).toHaveURL(/\/quiz\/3$/);
  await expect(banner(page)).toBeVisible();
  failure.on = false;
  expect((await call(page, 'PUT', '/me/profile', { weightKg: 75 })).status).toBe(200);

  await page.goto('/quiz/2');
  const question = page.getByRole('region', { name: 'В аккаунте другие ответы' });
  await expect(question.getByRole('listitem')).toHaveText(['Вес: в аккаунте 75, на устройстве 61']);
  await audit(page);
  await question.getByRole('button', { name: 'Оставить как в аккаунте' }).click();
  await expect(page.getByLabel('Вес, кг')).toHaveValue('75');
  // Рост с другого устройства не меняли — он дошёл без вопросов
  await expect.poll(async () => (await call(page, 'GET')).data).toMatchObject({ weightKg: 75, heightCm: 169 });
  expect(await stored(page)).toBeNull();
});

test('согласие на фото не сохранилось: галочка снята, причина названа', async ({ page }) => {
  await signUp(page);
  await page.route('**/api/me/consents', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { message: 'Внутренняя ошибка' } }) : route.fallback()));
  await page.goto('/quiz/6');
  const box = page.getByRole('checkbox', { name: /Согласен на обработку/ });
  await box.click();
  await expect(page.getByText('Внутренняя ошибка')).toBeVisible();
  await expect(box).not.toBeChecked();
});

test('премиум-капсула: гость прошёл анкету заново и вошёл — сначала вопрос, чьи ответы взять', async ({ page }) => {
  await signUp(page);
  const dict = (await call(page, 'GET', '/dictionaries')).data as { specialtyGroups: { id: string }[] };
  const saved = { gender: 'female', name: 'Мария', heightCm: 170, sizeTop: 'M', sizeBottom: 'M', dressCode: 'free', specialtyGroupIds: [dict.specialtyGroups[0].id], budgetRange: 'gt30' };
  expect((await call(page, 'PUT', '/premium/answers', { ...saved, complete: true })).status).toBe(200);
  // Те же ответы, но другой размер — как их оставляет гость, прошедший анкету до конца
  await page.evaluate((a) => localStorage.setItem('premium-quiz-v1', JSON.stringify({ v: 1, owner: null, savedAt: Date.now(), answers: a, completed: true })), { ...saved, sizeTop: 'XL' });
  await page.goto('/premium/capsule');
  const question = page.getByRole('region', { name: 'В аккаунте уже есть анкета' });
  await expect(question.getByRole('listitem')).toHaveText(['Размер верха: в аккаунте M, на устройстве XL']);
  await audit(page);
  const asked = page.waitForRequest((r) => r.url().endsWith('/api/premium/capsule'));
  await question.getByRole('button', { name: 'Взять новые ответы' }).click();
  expect((await asked).postDataJSON().answers.sizeTop).toBe('XL');
  await expect(question).toBeHidden();
});
