import { EmptyArt } from '@/components/EmptyArt';
import { ButtonLink } from '@/components/ui';

/**
 * 404 внутри админки и кабинета: меню раздела остаётся. Нет ли такой записи или раздел закрыт для роли, страница не различает
 * (pageMissing в lib/server-api.ts), поэтому называем обе причины.
 */
export function SectionNotFound({ home, label }: { home: string; label: string }) {
  return (
    <section className="container" style={{ padding: '80px var(--gutter)', textAlign: 'center' }}>
      <EmptyArt name="not-found" size={180} centered />
      <div className="eyebrow">Ошибка 404</div>
      <h1 style={{ fontSize: 'clamp(28px, 4vw, 40px)', margin: '12px 0 16px' }}>Страница не найдена или недоступна для вашей роли</h1>
      <p style={{ color: 'var(--c-text-muted)' }}>Проверьте адрес. Если раздел нужен вам для работы, попросите доступ у владельца.</p>
      <div style={{ marginTop: 24 }}>
        <ButtonLink href={home}>{label}</ButtonLink>
      </div>
    </section>
  );
}
