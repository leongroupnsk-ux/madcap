import { createHmac, randomBytes, randomInt } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test as base, type Page } from '@playwright/test';

/** Уникальный email тестового покупателя: e2e-<время>-<случайное>@example.ru */
export const uniqueEmail = () => `e2e-${Date.now()}-${randomBytes(3).toString('hex')}@example.ru`;

/** Сгенерированный пароль (в лог не пишется). */
export const newPassword = () => `E2e-${randomBytes(12).toString('base64url')}9`;

type Options = {
  /** Сразу закрыть cookie-баннер (выбор «только необходимые») — по умолчанию да */
  acceptCookies: boolean;
};

/**
 * Общие настройки тестов:
 * - у каждого теста свой адрес клиента в X-Forwarded-For: API доверяет прокси Next.js на loopback и считает
 *   лимиты регистрации/входа по IP, так повторные прогоны не упираются в «10 регистраций в час»;
 * - cookie-баннер закрыт заранее, чтобы не перекрывал кнопки внизу экрана (сам баннер проверяется отдельно).
 */
export const test = base.extend<Options>({
  acceptCookies: [true, { option: true }],
  extraHTTPHeaders: async ({}, use) => {
    await use({ 'X-Forwarded-For': `10.${randomInt(1, 255)}.${randomInt(1, 255)}.${randomInt(1, 255)}` });
  },
  page: async ({ page, acceptCookies }, use) => {
    if (acceptCookies) {
      await page.addInitScript(() => {
        try {
          if (!localStorage.getItem('cookie-consent')) localStorage.setItem('cookie-consent', 'essential');
        } catch {
          /* about:blank */
        }
      });
    }
    await use(page);
  },
});

export { expect };

/** Регистрация на открытой странице /register: email, пароль дважды, согласие. */
export async function register(page: Page, email: string, password: string) {
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByLabel('Повторите пароль').fill(password);
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Создать аккаунт' }).click();
}

/** Нет горизонтальной прокрутки страницы. */
export async function expectNoHorizontalScroll(page: Page) {
  const { scroll, client, culprits } = await page.evaluate(() => {
    const client = document.documentElement.clientWidth;
    // Для сообщения об ошибке — какие элементы вылезают за правый край
    const culprits = [...document.querySelectorAll('body *')]
      .filter((el) => el.getBoundingClientRect().right > client + 0.5)
      .slice(0, 5)
      .map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')} → ${Math.round(el.getBoundingClientRect().right)}px`);
    return { scroll: document.documentElement.scrollWidth, client, culprits };
  });
  expect(scroll, `ширина документа больше окна — есть горизонтальная прокрутка: ${culprits.join('; ')}`).toBeLessThanOrEqual(client);
}

/** Проверка axe по WCAG 2.1 A/AA; тест падает на нарушениях уровня serious и critical. */
export async function audit(page: Page) {
  // При переходе между страницами Next на миг убирает <title>: ждём новый. Страница совсем без заголовка здесь и упадёт
  await expect(page).toHaveTitle(/\S/);
  const res = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    // Значок и оверлей Next.js dev-режима — не часть сайта
    .exclude('nextjs-portal')
    .analyze();
  const bad = res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  const report = bad
    .map((v) => `${v.impact} ${v.id}: ${v.help}\n${v.nodes.map((n) => `   ${n.target.join(' ')} — ${n.failureSummary?.split('\n').slice(1, 2).join('')}`).join('\n')}`)
    .join('\n');
  expect(bad.length, `нарушения доступности:\n${report}`).toBe(0);
}

type Quiz = Record<string, unknown>;
const post = (page: Page, url: string, data: object) => page.request.post(url, { data, headers: { Origin: new URL(page.url()).origin } });

/** Новый покупатель: регистрация через API, вход остаётся в браузере */
export async function signIn(page: Page) {
  await page.goto('/');
  const password = newPassword();
  const reg = await post(page, '/api/auth/register', { email: uniqueEmail(), password, passwordRepeat: password, acceptTerms: true });
  expect(reg.ok(), await reg.text()).toBe(true);
}

/** Покупатель с пройденной анкетой: вход и ответы — через API, экран анкеты проверяют quiz.spec и quiz-draft.spec */
export async function buyer(page: Page, quiz: Quiz = {}) {
  await signIn(page);
  const dict = (await (await page.request.get('/api/dictionaries')).json()) as { colors: { id: string; name: string }[]; specialtyGroups: { specialties: { id: string; name: string }[] }[] };
  const specialty = dict.specialtyGroups.flatMap((g) => g.specialties).find((s) => s.name === 'Терапевт')!;
  const { dressColor, ...rest } = quiz as { dressColor?: string };
  const res = await page.request.put('/api/me/profile', {
    headers: { Origin: new URL(page.url()).origin },
    data: {
      gender: 'female', name: 'Анна', age: 30, heightCm: 172, weightKg: 60, sizeTop: 'M', sizeBottom: 'M', sizeShoes: '38', budgetRange: 'gt25', specialtyIds: [specialty.id], complete: true,
      ...(dressColor ? { dressCode: 'clinic', dressColorIds: [dict.colors.find((c) => c.name === dressColor)!.id] } : { dressCode: 'free' }),
      ...rest,
    },
  });
  expect(res.ok(), await res.text()).toBe(true);
}

/** То, что показало бы приложение на телефоне: шесть цифр по ключу и времени (RFC 6238). ahead = 1 — следующий код: сайт принимает его уже сейчас */
export function appCode(secret: string, ahead = 0) {
  const bits = [...secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const time = Buffer.alloc(8);
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + ahead));
  const mac = createHmac('sha1', key).update(time).digest();
  return String((mac.readUInt32BE(mac.at(-1)! & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
