import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/catalog';

/** Кабинеты, анкета, корзина и оформление, вход и страницы личных ссылок из писем и оплаты: посторонним там смотреть нечего (ТЗ §11) */
const CLOSED = [
  '/supplier', '/admin', '/account', '/quiz', '/capsule', '/cart', '/checkout', '/search', '/login', '/register', '/reset-password', '/verify-email',
  '/orders', '/pay', '/unsubscribe', '/restock', '/review-invites',
];

// SITE_NOINDEX читается при запросе: образ сайта у демо-стенда и боевого сервера один
export const dynamic = 'force-dynamic';

/** Демо-стенд (SITE_NOINDEX=1) закрыт целиком */
export default function robots(): MetadataRoute.Robots {
  if (process.env.SITE_NOINDEX === '1') return { rules: [{ userAgent: '*', disallow: '/' }] };
  return {
    rules: [{
      userAgent: '*',
      // Фото товаров лежат под /api/: закрытые целиком, они не попадали бы в поиск по картинкам
      allow: ['/', '/api/files/'],
      // Правило без конца — это начало адреса: «/supplier» закрывало и «/suppliers». Поэтому сам адрес, всё внутри него и он же с параметрами
      disallow: ['/api/', ...CLOSED.flatMap((p) => [`${p}$`, `${p}/`, `${p}?`])],
    }],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
