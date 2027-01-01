import type { StaffArea, StaffBadge } from '@aesculap/shared';

/** Меню админки по роли сотрудника (ТЗ §8); сервер всё равно проверяет доступ к каждому разделу. badge — счётчик «ждёт решения», waiting — где этот список, если раздел открывается на другом */
export const NAV: { href: string; label: string; area: StaffArea; badge?: StaffBadge; waiting?: string }[] = [
  // Первый доступный пункт — стартовая страница админки (/admin): владельцу и поддержке — дашборд
  { href: '/admin/dashboard', label: 'Дашборд', area: 'dashboard' },
  { href: '/admin/orders', label: 'Заказы и платежи', area: 'orders', badge: 'orders', waiting: '/admin/orders?status=problem' },
  { href: '/admin/applications', label: 'Заявки поставщиков', area: 'suppliers', badge: 'applications' },
  { href: '/admin/suppliers', label: 'Поставщики', area: 'suppliers' },
  { href: '/admin/moderation', label: 'Модерация товаров', area: 'moderation', badge: 'moderation' },
  { href: '/admin/content', label: 'Модерация контента', area: 'moderation', badge: 'content' },
  { href: '/admin/reviews', label: 'Модерация отзывов', area: 'moderation', badge: 'reviews' },
  { href: '/admin/storefront', label: 'Витрина', area: 'catalog' },
  { href: '/admin/editorial', label: 'Журнал редакции', area: 'editorial' },
  { href: '/admin/dictionaries', label: 'Справочники', area: 'catalog' },
  { href: '/admin/search', label: 'Поиск без результатов', area: 'catalog' },
  { href: '/admin/capsule', label: 'Подбор', area: 'catalog' },
  { href: '/admin/stylist', label: 'Консультации стилиста', area: 'stylist', badge: 'stylist' },
  { href: '/admin/premium', label: 'Заявки премиум', area: 'premium', badge: 'premium' },
  { href: '/admin/promotions', label: 'Акции', area: 'promotions', badge: 'promotions' },
  { href: '/admin/payouts', label: 'Выплаты поставщиков', area: 'payouts', badge: 'payouts' },
  { href: '/admin/users', label: 'Пользователи', area: 'users' },
  { href: '/admin/legal', label: 'Юридические страницы', area: 'system' },
  { href: '/admin/system', label: 'Сотрудники и настройки', area: 'system' },
  { href: '/admin/system/mail-templates', label: 'Шаблоны писем', area: 'system' },
];
