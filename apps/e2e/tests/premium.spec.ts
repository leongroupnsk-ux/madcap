import { audit, expect, expectNoHorizontalScroll, test } from './fixtures';

test('премиум: лендинг → анкета 7 шагов → капсула → заявка с проверкой телефона → подтверждение', async ({ page }) => {
  const next = () => page.getByRole('button', { name: 'Далее →' }).click();

  await page.goto('/premium');
  await expect(page.getByRole('heading', { level: 1, name: /кому не все равно/ })).toBeVisible();
  await page.getByRole('link', { name: /подобрать капсулу/ }).first().click();

  // 1 — для кого
  await expect(page).toHaveURL(/\/premium\/quiz\/1$/);
  await page.getByRole('group', { name: 'Для кого подбираем' }).getByRole('button', { name: 'Женский' }).click();
  await page.getByLabel('Имя').fill('Мария');
  await page.getByLabel('Возраст').fill('35');
  await next();

  // 2 — параметры
  await expect(page).toHaveURL(/\/premium\/quiz\/2$/);
  await page.getByLabel('Рост, см').fill('170');
  await page.getByLabel('Размер верха').selectOption('M');
  await page.getByLabel('Размер низа').selectOption('M');
  await next();

  // 3 — цвет формы; цветотип по желанию
  await expect(page).toHaveURL(/\/premium\/quiz\/3$/);
  await next();
  await expect(page.getByText('Выберите вариант')).toBeVisible();
  await page.getByRole('radio', { name: 'Выбираю свободно' }).check();
  await next();

  // 4 — где работаете: первая группа
  await expect(page).toHaveURL(/\/premium\/quiz\/4$/);
  // Карточки групп — кнопки-переключатели (aria-pressed)
  const group = page.locator('button[aria-pressed]').first();
  await group.click();
  await expect(group).toHaveAttribute('aria-pressed', 'true');
  await next();

  // 5 — бюджет
  await expect(page).toHaveURL(/\/premium\/quiz\/5$/);
  await page.getByRole('radiogroup', { name: 'Бюджет на капсулу' }).getByRole('radio', { name: 'Более 30 000 ₽' }).click();
  await next();

  // 6 — фото (гостю недоступны) → пропустить
  await expect(page).toHaveURL(/\/premium\/quiz\/6$/);
  await page.getByRole('button', { name: 'Пропустить' }).click();

  // 7 — проверка
  await expect(page).toHaveURL(/\/premium\/quiz\/7$/);
  await expect(page.getByRole('heading', { name: 'Всё выглядит верно?' })).toBeVisible();
  await expect(page.getByText('Мария · Женский · 35 лет')).toBeVisible();
  await expect(page.getByText('Выбираю свободно')).toBeVisible();
  await audit(page);
  await page.getByRole('button', { name: 'Создать мой профиль →' }).click();
  await expect(page.getByRole('heading', { name: 'Ваш персональный профиль готов' })).toBeVisible();
  await page.getByRole('link', { name: 'подобрать капсулу' }).click();

  // Капсула из премиальной коллекции
  await expect(page).toHaveURL(/\/premium\/capsule$/);
  await expect(page.getByRole('link', { name: /— карточка товара$/ }).first()).toBeVisible();
  await audit(page);
  await page.getByRole('button', { name: 'оставить заявку' }).click();

  // Заявка: телефон проверяется до отправки
  const dialog = page.getByRole('dialog', { name: 'Оставьте контакты' });
  await expect(dialog.getByLabel('Ваше имя *')).toHaveValue('Мария');
  await dialog.getByLabel('Телефон *').fill('12345');
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Отправить заявку' }).click();
  await expect(dialog.getByText('Телефон в формате +7 (999) 123-45-67')).toBeVisible();
  await expect(dialog.getByLabel('Телефон *')).toHaveAttribute('aria-invalid', 'true');
  await audit(page);

  // Маска приводит ввод к +7 (999) 123-45-67
  await dialog.getByLabel('Телефон *').fill('89991234567');
  await expect(dialog.getByLabel('Телефон *')).toHaveValue('+7 (999) 123-45-67');
  await dialog.getByRole('radio', { name: 'WhatsApp' }).check();
  await dialog.getByRole('button', { name: 'Отправить заявку' }).click();

  await expect(dialog.getByRole('status')).toContainText('Заявка отправлена');
  await expect(dialog.getByRole('status')).toContainText('в WhatsApp');
  await dialog.getByRole('button', { name: 'Готово' }).click();
  await expect(dialog).toBeHidden();
});

test('премиум-капсула на телефоне: «Назад на сайт» целиком на экране', async ({ page }) => {
  for (const width of [320, 360, 430]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto('/premium/capsule');
    // Прокрутка вбок в премиуме выключена стилями, поэтому общая проверка обрезанную ссылку не увидит
    const box = (await page.getByRole('link', { name: /Назад на сайт/i }).first().boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
});

test('частые пересчёты капсулы: причина и срок на экране, прежняя капсула и заявка остаются', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const REFUSED = { status: 429, json: { message: 'Слишком много попыток. Повторите через 4 мин.' } };
  const item = (slot: string, n: number) => ({
    slot, slotLabel: slot === 'top' ? 'Верх' : 'Низ', productId: `${slot}-${n}`, variantId: `00000000-0000-4000-8000-00000000000${n}`, slug: `${slot}-${n}`, title: `${slot === 'top' ? 'Топ' : 'Брюки'} ${n}`, brand: 'МедТекс',
    color: 'Белый', colorHex: '#fff', size: 'M', heightRange: null, notes: [], price: n * 100_000, oldPrice: null, image: null,
  });
  let open = false;
  let asked = 0;
  await page.route('**/api/premium/capsule', (r) => {
    asked++;
    const { variantNo, overrides } = r.request().postDataJSON() as { variantNo: number; overrides: { top?: string } };
    if (!open) return r.fulfill(REFUSED);
    const top = overrides.top ? 5 : variantNo;
    return r.fulfill({ json: { variantNo, variants: 2, title: 'Белая капсула', note: '', size: 'M', items: [{ ...item('top', top), alternatives: [item('top', 5)] }, { ...item('pants', variantNo), alternatives: [] }], gaps: [], count: 2, total: (top + variantNo) * 100_000, budget: null, overBudget: false, explanations: [] } });
  });
  await page.route('**/api/premium/contact-options', (r) => r.fulfill({ json: { telegram: true } }));
  const sent: { variantNo: number; overrides: object }[] = [];
  await page.route('**/api/premium/leads', (r) => {
    sent.push(r.request().postDataJSON());
    return r.fulfill({ status: 201, json: { telegramUrl: 'https://t.me/shop_test_bot?start=lead_code' } });
  });
  await page.addInitScript(() =>
    localStorage.setItem('premium-quiz-v1', JSON.stringify({ v: 1, owner: null, savedAt: Date.now(), completed: true, answers: { gender: 'female', name: 'Мария', heightCm: 170, sizeTop: 'M', specialtyGroupIds: ['00000000-0000-4000-8000-000000000001'], budgetRange: 'gt30' } })),
  );

  // Капсулы ещё нет: причина и срок, повтор открывает её
  await page.goto('/premium/capsule');
  await expect(page.getByRole('heading', { level: 1, name: 'Не получилось загрузить' })).toBeVisible();
  await expect(page.getByText('Слишком много попыток. Повторите через 4 мин. Ваши ответы на месте.')).toBeVisible();
  await expectNoHorizontalScroll(page);
  await audit(page);
  open = true;
  await page.getByRole('button', { name: 'повторить' }).click();
  await expect(page.getByRole('link', { name: 'Топ 1 — карточка товара' })).toBeVisible();

  // Капсула уже на экране: другой вариант не посчитался — остаётся прежний, вместе с его заменами
  open = false;
  const before = asked;
  await page.getByRole('button', { name: '02', exact: true }).click();
  const notice = page.getByRole('alert').filter({ hasText: 'Капсула пока прежняя. Слишком много попыток. Повторите через 4 мин.' });
  await expect(notice).toBeVisible();
  await expect(page.getByRole('link', { name: 'Топ 1 — карточка товара' })).toBeVisible();
  await expect(page.getByRole('button', { name: '01', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '↻ Заменить' }).click();
  await page.getByRole('button', { name: 'Выбрать Топ 5, Белый' }).click();
  await expect(notice).toBeVisible();
  await expect(page.getByRole('link', { name: 'Топ 1 — карточка товара' })).toBeVisible();
  // Сами не повторяем — только по кнопке
  expect(asked).toBe(before + 2);
  await audit(page);

  // Заявка уходит на то, что на экране, а не на непосчитанную замену
  await page.getByRole('button', { name: 'оставить заявку' }).click();
  const dialog = page.getByRole('dialog', { name: 'Оставьте контакты' });
  await dialog.getByLabel('Телефон *').fill('89991234567');
  await dialog.getByRole('radio', { name: 'Telegram' }).check();
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Отправить заявку' }).click();
  // Ссылка на бота личная: класс просит Метрику её не отправлять
  await expect(dialog.getByRole('link', { name: 'Открыть Telegram' })).toHaveClass(/ym-disable-tracklink/);
  expect(sent).toEqual([expect.objectContaining({ variantNo: 1, overrides: {} })]);
  await dialog.getByRole('button', { name: 'Готово' }).click();

  open = true;
  await notice.getByRole('button', { name: 'Повторить' }).click();
  await expect(page.getByRole('link', { name: 'Топ 5 — карточка товара' })).toBeVisible();
  await expect(notice).toBeHidden();
});
