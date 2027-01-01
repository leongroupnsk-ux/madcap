import type { MetadataRoute } from 'next';
import { BRAND } from '@/lib/brand';

/** Имя и значок для «Добавить на главный экран». Открывается в обычном браузере: оплате и ПВЗ нужны адресная строка и «Назад» */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: `${BRAND.name} — медицинская одежда`,
    short_name: BRAND.name,
    lang: 'ru',
    start_url: '/',
    display: 'browser',
    background_color: '#F7F4ED',
    theme_color: '#123D32',
    icons: [
      { src: '/design/brand/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/design/brand/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/design/brand/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
