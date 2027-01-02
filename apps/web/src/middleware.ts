import { NextResponse, type NextRequest } from 'next/server';

/**
 * Только для админки: передаёт адрес страницы в серверный layout (заголовки x-pathname и x-search). По нему layout
 * возвращает сотрудника после входа туда, куда вела ссылка из письма, и решает, вести ли его без обязательного кода входа на /admin/security.
 */
export function middleware(req: NextRequest) {
  const headers = new Headers(req.headers);
  headers.set('x-pathname', req.nextUrl.pathname);
  headers.set('x-search', req.nextUrl.search);
  return NextResponse.next({ request: { headers } });
}

export const config = { matcher: ['/admin', '/admin/:path*'] };
