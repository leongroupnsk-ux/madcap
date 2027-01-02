import { cookies } from 'next/headers';
import { NextResponse, type NextRequest } from 'next/server';
import { one, type SearchParams } from './params';

/**
 * Ссылка из письма с личным кодом (?token=…). Код не остаётся в адресе страницы: строку браузера читают счётчик посещений и
 * капча, она попадает в историю и в заголовок Referer. Middleware перекладывает код в cookie этой страницы, а в адресе
 * оставляет метку (?link=…): по ней работают обновление и «назад», а две ссылки в соседних вкладках не путаются.
 */
const MARK = 'link';
const cookieName = (mark: string) => `link-${mark}`;
const DAY_S = 86_400;
/** Наши коды не длиннее 80 символов; слишком длинную cookie браузер отбросил бы молча */
const MAX_TOKEN = 200;

export async function openLetterLink(req: NextRequest, token: string) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  const mark = [...hash.slice(0, 6)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const url = req.nextUrl.clone();
  url.searchParams.delete('token');
  url.searchParams.set(MARK, mark);
  const res = NextResponse.redirect(url);
  if (token.length <= MAX_TOKEN)
    res.cookies.set(cookieName(mark), token, { httpOnly: true, secure: url.protocol === 'https:', sameSite: 'lax', path: url.pathname, maxAge: DAY_S });
  return res;
}

/** Код из письма, ссылку которого открыли в этом браузере. null — страницу открыли без ссылки или больше суток назад */
export async function letterToken(searchParams: SearchParams): Promise<string | null> {
  const mark = one((await searchParams)[MARK]);
  return (mark && (await cookies()).get(cookieName(mark))?.value) || null;
}
