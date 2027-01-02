import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { NextRequest } from '../../web/node_modules/next/server';
import { describe, expect, it } from 'vitest';
import { counted, pageAddress } from '../../web/src/lib/page-address';
import { config as web, middleware } from '../../web/src/middleware';

/** Адреса страниц: что из них уходит в Метрику и что остаётся в строке браузера после ссылки из письма (apps/web, lib/page-address.ts и lib/letter-link.ts) */
const SITE = 'https://shop.test';
const TOKEN = 'Zb3-k_9xQw7TtR2LmN5vYc8PdF1hJ6sG4aEoUi0BqKM';

describe('адрес для аналитики', () => {
  it('остаются запрос, фильтры каталога и метки рекламы', () => {
    for (const same of ['/', '/catalog/halaty?size=M&color=1&color=2&sort=price_asc&page=2', '/search?q=%D0%BA%D0%BE%D1%81%D1%82%D1%8E%D0%BC', '/?utm_source=ya&utm_campaign=spring&yclid=12&ysclid=ab&gclid=c', '/?ymclid=1&yzclid=2&yqrid=3', '/suppliers'])
      expect(pageAddress(SITE + same)).toBe(SITE + same);
  });

  it('уходят коды, адрес возврата, незнакомые параметры, якорь и номер заказа', () => {
    expect(pageAddress(`${SITE}/reset-password?token=${TOKEN}&utm_source=mail`)).toBe(`${SITE}/reset-password?utm_source=mail`);
    expect(pageAddress(`${SITE}/login?next=${encodeURIComponent('/admin/users?q=anna@example.ru')}#x`)).toBe(`${SITE}/login`);
    expect(pageAddress(`${SITE}/account?welcome=1#reviews`)).toBe(`${SITE}/account`);
    expect(pageAddress(`${SITE}/account/orders/MK-2611-0042`)).toBe(`${SITE}/account/orders`);
    expect(pageAddress(`${SITE}/orders/MK-2611-0042/result`)).toBe(`${SITE}/orders`);
    expect(pageAddress(`${SITE}/admin/users?q=anna@example.ru`)).toBe(`${SITE}/admin`);
  });

  it('источник с чужого сайта — так же; пустой и непонятный — пустая строка', () => {
    expect(pageAddress('https://mail.example/inbox?uid=42#letter/7')).toBe('https://mail.example/inbox');
    expect(pageAddress('android-app://com.example.mail/')).toBe('android-app://com.example.mail/');
    expect(pageAddress('')).toBe('');
    expect(pageAddress('about')).toBe('');
  });

  it('счётчика нет там, где адрес личный: заказ и вход сотрудника', () => {
    for (const [pathname, next] of [['/account/orders/MK-1', null], ['/orders/MK-1/result', null], ['/login', '/admin/users?q=anna@example.ru'], ['/login', '/orders/MK-1/result'], ['/register', '/account/orders/MK-1']] as const)
      expect(counted(pathname, next), `${pathname} ${next}`).toBe(false);
    for (const [pathname, next] of [['/', null], ['/account', null], ['/suppliers', null], ['/checkout', null], ['/login', null], ['/login', '/checkout'], ['/register', '/quiz/review']] as const)
      expect(counted(pathname, next), `${pathname} ${next}`).toBe(true);
  });
});

describe('ссылка из письма', () => {
  const open = async (address: string) => {
    const res = await middleware(new NextRequest(SITE + address));
    return { to: res.headers.get('location'), cookies: res.headers.getSetCookie(), status: res.status };
  };
  /** Все страницы, на которые письма ведут с кодом, — из исходников API: новая появится здесь сама */
  const src = path.join(__dirname, '../src');
  const pages = [...new Set(readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).flatMap((f) => [...readFileSync(path.join(src, f), 'utf8').matchAll(/webOrigin\}(\/(?!api\/)[\w/-]+)\?token=/g)].map((m) => m[1])))].sort();

  it('код уходит из адреса в cookie этой страницы, остальные параметры остаются', async () => {
    expect(pages).toEqual(['/reset-password', '/restock/unsubscribe', '/review-invites/unsubscribe', '/supplier/invite', '/unsubscribe', '/verify-email']);
    for (const page of pages) {
      expect(web.matcher, page).toContain(page);
      const { status, to, cookies } = await open(`${page}?token=${TOKEN}&utm_source=mail`);
      expect(status).toBe(307);
      const mark = /^https:\/\/shop\.test([\w/-]+)\?utm_source=mail&link=([0-9a-f]{12})$/.exec(to!);
      expect(mark?.[1], to!).toBe(page);
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toMatch(new RegExp(`^link-${mark![2]}=${TOKEN}; Path=${page}; `));
      for (const flag of [/; HttpOnly/i, /; Secure/i, /; SameSite=lax/i, /; Max-Age=86400/i]) expect(cookies[0]).toMatch(flag);
    }
  });

  it('две ссылки в соседних вкладках не путаются, одна и та же — одна метка', async () => {
    const [a, b, again] = [await open('/reset-password?token=one'), await open('/reset-password?token=two'), await open('/reset-password?token=one')];
    expect(a.to).not.toBe(b.to);
    expect(again.to).toBe(a.to);
  });

  it('повторённый код — первый; слишком длинный не сохраняется, но и в адресе не остаётся', async () => {
    expect((await open('/verify-email?token=a&token=b')).cookies[0]).toContain('=a; ');
    const long = await open(`/verify-email?token=${'a'.repeat(3000)}`);
    expect(long.to).toMatch(/\/verify-email\?link=[0-9a-f]{12}$/);
    expect(long.cookies).toEqual([]);
  });

  it('без кода страница открывается как есть; админка по-прежнему узнаёт свой адрес', async () => {
    expect(await open('/reset-password')).toMatchObject({ status: 200, to: null, cookies: [] });
    const admin = await middleware(new NextRequest(`${SITE}/admin/users?q=1&token=x`));
    expect(admin.headers.get('location')).toBeNull();
    expect([admin.headers.get('x-middleware-request-x-pathname'), admin.headers.get('x-middleware-request-x-search')]).toEqual(['/admin/users', '?q=1&token=x']);
  });
});
