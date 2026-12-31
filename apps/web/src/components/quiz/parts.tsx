'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react';
import type { Answers } from '@/lib/useAnswers';
import { FIELD_LABELS, valueText } from './labels';

/** Общие части двух анкет. Классы приходят из css-модуля анкеты: у обычной и премиальной они называются одинаково */
export type Css = Readonly<Record<string, string>>;

export const fieldId = (key: string) => `quiz-${key}`;
const errorId = (key: string) => `${fieldId(key)}-error`;
const hintId = (key: string) => `${fieldId(key)}-hint`;

/** Чем описано поле или группа: подсказка и ошибка */
export const describedBy = (key: string, error?: string, hint?: boolean) => [hint && hintId(key), error && errorId(key)].filter(Boolean).join(' ') || undefined;
export const inputProps = (key: string, error?: string, hint?: boolean) => ({ id: fieldId(key), 'aria-invalid': error ? true : undefined, 'aria-describedby': describedBy(key, error, hint) });

export const FieldError = ({ s, name, error }: { s: Css; name: string; error?: string }) =>
  error ? (
    <p id={errorId(name)} className={s.error}>
      {error}
    </p>
  ) : null;
export const FieldHint = ({ s, name, children }: { s: Css; name: string; children: ReactNode }) => (
  <p id={hintId(name)} className={s.fieldHint}>
    {children}
  </p>
);

/** Поле с подписью. Подсказка и ошибка — вне label: иначе скринридер читал бы их как имя поля */
export function Field({ s, name, label, hint, error, children }: { s: Css; name: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <div className={s.field}>
      <label htmlFor={fieldId(name)} className={s.label}>
        {label}
      </label>
      {children}
      {hint && (
        <FieldHint s={s} name={name}>
          {hint}
        </FieldHint>
      )}
      <FieldError s={s} name={name} error={error} />
    </div>
  );
}

/** Справочник загружает серверная страница: повтор обновляет её, введённые ответы остаются */
export function DictRetry({ s, what }: { s: Css; what: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <div className={s.banner} role="alert">
      <span>Не получилось загрузить {what}.</span>
      <button type="button" disabled={pending} onClick={() => start(() => router.refresh())}>
        {pending ? 'Загружаем…' : 'Загрузить ещё раз'}
      </button>
    </div>
  );
}

type NoticeProps = {
  s: Css;
  q: Pick<Answers<object>, 'who' | 'problem' | 'wrong' | 'retry' | 'stored'>;
  /** Раздел анкеты и страница в нём: сюда вернёт вход */
  base: '/quiz' | '/premium/quiz';
  at: number | 'review';
  /** Какие ответы на каком шаге */
  fields: readonly (readonly string[])[];
  /** Куда выйти, если «Сохранить и выйти» не удалось */
  exit?: string;
  onRetry?: () => Promise<unknown>;
};

/** Почему ответы ещё не в аккаунте и что с этим сделать */
export function QuizNotice({ s, q, base, at, fields, exit, onRetry = q.retry }: NoticeProps) {
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const wrong = Object.keys(q.wrong).map((f) => ({ f, n: fields.findIndex((list) => list.includes(f)) + 1 })).filter(({ n }) => n !== at);
  // Кнопки шага внизу: на телефоне сообщение вверху страницы иначе не увидеть
  useEffect(() => {
    box.current?.scrollIntoView({ block: 'nearest' });
  }, [q.problem, q.who, exit]);
  if (q.who !== 'expired' && !q.problem && !wrong.length && !exit) return null;
  const kept = q.stored === 'device' ? ' Ответы сохранены на этом устройстве.' : q.stored === 'tab' ? ' Не закрывайте вкладку: ответы хранятся только в ней.' : '';
  return (
    <div ref={box} className={s.banner} role="alert">
      {q.who === 'expired' ? (
        <>
          <span>Сессия закончилась.{kept}</span>
          <Link href={`/login?next=${base}/${at}`}>Войти</Link>
        </>
      ) : (
        q.problem && (
          <>
            <span>
              {q.problem.text}
              {q.problem.offline && kept}
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await onRetry();
                setBusy(false);
              }}
            >
              {busy ? 'Повторяем…' : 'Повторить'}
            </button>
          </>
        )
      )}
      {wrong.map(({ f, n }) => (
        <Link key={f} href={`${base}/${n}`}>
          Проверьте {FIELD_LABELS[f].toLowerCase()} — шаг {n}
        </Link>
      ))}
      {exit && (
        <div>
          В аккаунт сохранилось не всё. <Link href={exit}>Всё равно выйти</Link>
        </div>
      )}
    </div>
  );
}

/** Пока ответы загружаются: заголовок без полей выглядел бы сломанной страницей */
export const QuizLoading = ({ s }: { s: Css }) => (
  <p className={s.lead} role="status">
    Загружаем ваши ответы…
  </p>
);

/** Ответы без входа и готовая анкета аккаунта расходятся: молча не выбираем — на общем компьютере они могли остаться от другого человека */
export function QuizConflict({ s, q }: { s: Css; q: Pick<Answers<object>, 'conflict' | 'resolve'> }) {
  if (!q.conflict) return null;
  const { was, now, fields, own } = q.conflict;
  const value = (o: object, f: string) => valueText(f, (o as Record<string, unknown>)[f]);
  return (
    <section className={s.conflict} aria-labelledby="quiz-conflict">
      <h2 id="quiz-conflict" className={s.subhead}>
        {own ? 'В аккаунте другие ответы' : 'В аккаунте уже есть анкета'}
      </h2>
      <p>{own ? 'На этом устройстве остались ответы, которые не успели сохраниться, а в аккаунте их с тех пор изменили.' : 'На этом устройстве остались другие ответы, их заполняли без входа.'} Отличается:</p>
      <ul>
        {fields.map((f) => (
          <li key={f}>
            {FIELD_LABELS[f]}
            {/* Специальности и цвета хранятся кодами: их названия есть не на каждом шаге */}
            {!f.endsWith('Ids') && `: в аккаунте ${value(was, f)}, на устройстве ${value(now, f)}`}
          </li>
        ))}
      </ul>
      <div>
        <button type="button" className={s.next} onClick={() => q.resolve(true)}>
          {own ? 'Взять ответы с устройства' : 'Взять новые ответы'}
        </button>
        <button type="button" className={s.skip} onClick={() => q.resolve(false)}>
          {own ? 'Оставить как в аккаунте' : 'Оставить прежние'}
        </button>
      </div>
    </section>
  );
}
