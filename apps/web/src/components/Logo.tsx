import { BRAND } from '@/lib/brand';
import l from './logo.module.css';

/** Знак: капсула с V-образным воротом формы. Корпус — цветом текста, ворот — персиковый; те же линии в public/design/brand и app/icon.svg */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 44" className={`${l.mark} ${className ?? ''}`} aria-hidden focusable="false">
      <path fill="currentColor" d="M0 12a12 12 0 0 1 24 0v9.2H0zM0 22.8h24V32a12 12 0 0 1-24 0z" />
      <path fill="#F3AE79" d="M4.711 2.467L12 13.4 19.289 2.467A12 12 0 0 1 21.349 4.477L12 18.5 2.651 4.477A12 12 0 0 1 4.711 2.467Z" />
    </svg>
  );
}

/** Логотип: знак и название. Цвет — от родителя, размер — в px по тексту, inherit — тоже от родителя; suffix — «premium» у премиум-раздела */
export function Logo({ size = 21, suffix }: { size?: number | 'inherit'; suffix?: string }) {
  return (
    <span className={l.logo} style={{ fontSize: size }}>
      <LogoMark />
      {BRAND.name}
      {/* Пробел не виден, но без него скринридер читает название и приставку слитно */}
      {suffix && <small> {suffix}</small>}
    </span>
  );
}
