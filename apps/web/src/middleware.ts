import { NextResponse, type NextRequest } from 'next/server';
import { openLetterLink } from './lib/letter-link';

/**
 * Страницы личных ссылок из писем: код из адреса убирается до того, как страница откроется (lib/letter-link.ts).
 * Админка: адрес страницы передаётся в серверный layout (заголовки x-pathname и x-search). По нему layout возвращает
 * сотрудника после входа туда, куда вела ссылка из письма, и решает, вести ли его без обязательного кода входа на /admin/security.
 */
export function middleware(req: NextRequest) {
  const { pathname, search, searchParams } = req.nextUrl;
  if (!/^\/admin(\/|$)/.test(pathname)) {
    const token = searchParams.get('token');
    return token === null ? NextResponse.next() : openLetterLink(req, token);
  }
  const headers = new Headers(req.headers);
  headers.set('x-pathname', pathname);
  headers.set('x-search', search);
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ['/admin', '/admin/:path*', '/reset-password', '/verify-email', '/unsubscribe', '/restock/unsubscribe', '/review-invites/unsubscribe', '/supplier/invite'],
};
