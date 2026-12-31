'use client';

import { BUDGETS, COLOR_TYPES, bodyTypeOf, colorTypeOf } from '@aesculap/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { dressText } from '@/components/quiz/labels';
import { DictRetry, QuizConflict, QuizLoading, QuizNotice } from '@/components/quiz/parts';
import s from '@/components/quiz/quiz.module.css';
import { QUIZ_FIELDS, useQuiz } from '@/components/quiz/useQuiz';
import { useLeft, useStepHeading } from '@/components/quiz/useStep';
import { Button } from '@/components/ui';
import type { Dictionaries } from '@/lib/types';
import { GOALS, reachGoal } from '@/lib/metrika';

const age = (n?: number | null) => (n ? `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'год' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'года' : 'лет'}` : null);

/** «Всё выглядит верно?» — проверка ответов перед созданием профиля (ТЗ §5.1). */
export function Review({ groups, colors }: { groups: Dictionaries['specialtyGroups']; colors: Dictionaries['colors'] }) {
  const router = useRouter();
  const q = useQuiz();
  const { answers: d, who, photos } = q;
  const [busy, setBusy] = useState(false);
  const heading = useStepHeading();
  const left = useLeft();
  /** Не удалось именно создание профиля: тогда «Повторить» повторяет его, а не только отправку ответов */
  const [failed, setFailed] = useState(false);
  const names = groups.flatMap((g) => g.specialties).filter((sp) => d.specialtyIds?.includes(sp.id)).map((sp) => sp.name);
  const ct = colorTypeOf(d.skinTone, d.hair);
  // Порядок карточек — как в макете (две колонки). Значения — только из ответов: в макете возраст/рост
  // в сводке не совпадают с шагами (ТЗ §12 п.12), здесь всё берётся из анкеты.
  const cards: [string, string | null, number | null, string?][] = [
    ['Имя', [d.name, d.gender === 'female' ? 'Женский' : d.gender === 'male' ? 'Мужской' : null, age(d.age)].filter(Boolean).join(' · ') || null, 1],
    ['Параметры', [d.heightCm && `${d.heightCm} см`, d.weightKg && `${d.weightKg} кг`].filter(Boolean).join(' · ') || null, 2],
    ['Размер', [d.sizeTop && `Верх: ${d.sizeTop}`, d.sizeBottom && `Низ: ${d.sizeBottom}`, d.sizeShoes && `Обувь: ${d.sizeShoes}`].filter(Boolean).join(' · ') || null, 2],
    ['Тип фигуры', bodyTypeOf(d.sizeTop, d.sizeBottom), null],
    ['Цвет формы', dressText(d.dressCode, colors.filter((c) => d.dressColorIds?.includes(c.id)).map((c) => c.name)), 3, 'Не указан'],
    ['Цветотип', ct ? COLOR_TYPES[ct].label : null, 3],
    // Без справочника известно только, сколько отмечено
    ['Профессия', names.join(', ') || (d.specialtyIds?.length ? `отмечено: ${d.specialtyIds.length}` : null), 4],
    ['Бюджет', BUDGETS.find((b) => b.id === d.budgetRange)?.label ?? null, 5],
    ['Фотографии', q.authed ? `${photos.length} фото` : who === 'guest' ? 'после создания профиля' : null, 6],
  ];

  const create = async () => {
    if (who === 'guest') return router.push('/register?next=/quiz/review');
    if (who === 'expired') return router.push('/login?next=/quiz/review');
    setBusy(true);
    // Пока сервер не сказал, кто перед нами, ни создавать профиль, ни предлагать регистрацию нельзя
    if (who === 'unknown') await q.retry();
    else if ((await q.save({}, true)).ok) {
      // Цель Метрики «анкета пройдена» (если счётчик подключён)
      void reachGoal(GOALS.quizDone);
      if (left.current) return;
      return router.push('/quiz/done');
    } else setFailed(true);
    setBusy(false);
  };

  return (
    <div className={s.reviewWrap}>
      <div className="eyebrow" style={{ color: 'var(--c-text-label)' }}>
        Ваши данные
      </div>
      <h1 ref={heading} tabIndex={-1} className={s.title}>
        Всё выглядит верно?
      </h1>
      <p className={s.lead} style={{ marginTop: 16 }}>
        Проверьте профиль — любой блок можно изменить отдельно.
      </p>
      <QuizNotice s={s} q={q} base="/quiz" at="review" fields={QUIZ_FIELDS} onRetry={failed ? create : undefined} />
      {(!groups.length || !colors.length) && <DictRetry s={s} what="названия специальностей и цветов" />}
      {!q.ready && <QuizLoading s={s} />}
      {q.conflict ? (
        <QuizConflict s={s} q={q} />
      ) : (
        q.ready && (
          <>
            <div className={s.reviewGrid}>
              {cards.map(([label, value, step, empty = 'не указано']) => (
                <div key={label} className={s.reviewCard}>
                  <div className={s.reviewHead}>
                    {label}
                    {step && <Link href={`/quiz/${step}`}>Изменить</Link>}
                  </div>
                  <p className={s.reviewValue}>{value ?? <span className={s.reviewEmpty}>{empty}</span>}</p>
                </div>
              ))}
            </div>
            <div className={s.reviewNav}>
              <Button className={s.cta} onClick={create} disabled={busy}>
                {busy ? 'Подождите…' : who === 'guest' ? 'Создать аккаунт и профиль →' : who === 'expired' ? 'Войти и создать профиль →' : who === 'unknown' ? 'Повторить' : 'Создать мой профиль →'}
              </Button>
            </div>
            {who === 'guest' && <p className={s.reviewNote}>Чтобы сохранить профиль и собрать капсулу, нужен аккаунт — ответы перенесём автоматически.</p>}
          </>
        )
      )}
    </div>
  );
}
