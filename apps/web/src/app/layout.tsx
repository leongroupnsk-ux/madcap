import type { Metadata } from 'next';
// Первым: стили компонентов перебивают общие только тогда, когда идут после них
import './globals.css';
import { fontFaces, fontVariables } from '@/fonts';
import { SupportProvider } from '@/components/support/Support';
import { BRAND } from '@/lib/brand';
import { SITE_URL } from '@/lib/catalog';
import { publicConfig } from '@/lib/public-config';

// Шрифты макета — локальные файлы (src/fonts): Prata, Playfair Display, Manrope, JetBrains Mono
void fontFaces;

// Значки вкладки и телефона и картинка для соцсетей — файлы рядом: icon.svg, favicon.ico, apple-icon.png, opengraph-image.png
export const metadata: Metadata = {
  title: { default: `${BRAND.name} — медицинская одежда и рабочая капсула`, template: `%s — ${BRAND.name}` },
  applicationName: BRAND.name,
  metadataBase: new URL(SITE_URL),
  openGraph: { type: 'website', siteName: BRAND.name, locale: 'ru_RU' },
  description: 'Маркетплейс медицинской одежды: персональная капсула формы под специальность, размеры и бюджет.',
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const { support } = await publicConfig();
  return (
    <html lang="ru" className={fontVariables}>
      <body>
        {/* Контакты поддержки — в корне: они нужны витрине, кабинету, админке и экранам ошибок */}
        <SupportProvider initial={support}>{children}</SupportProvider>
      </body>
    </html>
  );
}
