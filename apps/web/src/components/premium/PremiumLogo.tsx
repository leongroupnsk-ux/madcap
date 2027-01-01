import Link from 'next/link';
import { BRAND } from '@/lib/brand';
import { Logo } from '../Logo';
import s from './premium.module.css';

/** Логотип премиум-раздела: светлый знак, название и «premium»; small — в анкете */
export function PremiumLogo({ small, href = '/premium', onNavigate }: { small?: boolean; href?: string; onNavigate?: () => void }) {
  return (
    <Link href={href} onNavigate={onNavigate} className={`${s.logo} ${small ? s.logoSm : ''}`} aria-label={`${BRAND.name} premium — на главную премиум-раздела`}>
      <Logo size={small ? 20 : 30} suffix="premium" />
    </Link>
  );
}
