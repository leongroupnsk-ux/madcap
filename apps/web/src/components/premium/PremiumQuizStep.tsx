'use client';

import { COLOR_TYPES, MAX_PROFILE_PHOTOS, PREMIUM_BUDGETS, PREMIUM_QUIZ_STEPS, SHOE_SIZES, SIZES, bodyTypeOf, colorTypeOf, premiumAnswersSchema, premiumCompleteSchema, type PremiumAnswers } from '@aesculap/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DressColor } from '@/components/quiz/DressColor';
import { SHOE_HINT, dressText } from '@/components/quiz/labels';
import { DictRetry, Field, FieldError, QuizConflict, QuizLoading, QuizNotice, describedBy, fieldId, inputProps } from '@/components/quiz/parts';
import { useLeft, useStep, useStepHeading, type Errors } from '@/components/quiz/useStep';
import { api, isApiError } from '@/lib/api';
import { PHOTO_ACCEPT, PHOTO_MAX_MB, PHOTO_TOO_BIG, preparePhoto } from '@/lib/photo';
import type { Dictionaries } from '@/lib/types';
import { PremiumLogo } from './PremiumLogo';
import s from './premium.module.css';
import { PREMIUM_FIELDS, usePremiumQuiz } from './usePremiumQuiz';

type Lists = { groups: Dictionaries['specialtyGroups']; colors: Dictionaries['colors'] };
const TITLES = ['Для кого подбираем?', 'Ваши параметры', 'Цвет формы', 'Где вы работаете?', 'Сколько вы готовы потратить?', 'Покажите себя'];
const LEADS = [
  'Учитываем посадку и размерную сетку брендов.',
  'Достаточно приблизительных значений - они помогут определить посадку.',
  'От этого зависит, в каких цветах искать верх и низ.',
  'От специальности зависят требования к ткани, крою и обработке.',
  '',
  'Добавьте от 1 до 3 фотографий. Они помогают уточнить рекомендации, но не заменяют примерку.',
];
const STEPS = 6;
const PHOTO_SLOTS = 3;

/** Шаги 1–6 премиум-анкеты (кадры .Premium-Quiz-1…6) */
export function PremiumQuizStep({ step, groups, colors }: { step: number } & Lists) {
  const q = usePremiumQuiz();
  const { d, set, errors, busy, next, back, leave, exit, resolve, heading, stuck } = useStep<PremiumAnswers>(
    q,
    { step: PREMIUM_QUIZ_STEPS[step - 1], server: premiumAnswersSchema, fields: PREMIUM_FIELDS[step - 1] },
    `/premium/quiz/${step + 1}`,
    '/premium',
  );

  return (
    <div className={s.quiz}>
      <div className={s.quizWrap}>
        <PremiumLogo small onNavigate={leave} />
        <div className={s.progressHead}>
          <span>АНКЕТА ПРОФИЛЯ</span>
          <span>
            {step} из {STEPS}
          </span>
        </div>
        <div className={s.bar} role="progressbar" aria-valuemin={1} aria-valuemax={STEPS} aria-valuenow={step} aria-label="Прогресс анкеты">
          <span style={{ width: `${(step / STEPS) * 100}%` }} />
        </div>
        <div className={s.stepRow}>
          <span>ШАГ 0{step}</span>
          <button type="button" onClick={exit} disabled={!q.ready || busy}>
            СОХРАНИТЬ И ВЫЙТИ
          </button>
        </div>
        <h1 ref={heading} tabIndex={-1} className={s.title}>
          {TITLES[step - 1]}
        </h1>
        {LEADS[step - 1] && <p className={s.lead}>{LEADS[step - 1]}</p>}
        <QuizNotice s={s} q={q} base="/premium/quiz" at={step} fields={PREMIUM_FIELDS} exit={stuck ? '/premium' : undefined} />

        {!q.ready && <QuizLoading s={s} />}
        {q.conflict ? (
          <QuizConflict s={s} q={{ ...q, resolve }} />
        ) : (
          q.ready && (
            <>
              {step === 1 && <Step1 d={d} set={set} errors={errors} />}
              {step === 2 && <Step2 d={d} set={set} errors={errors} />}
              {step === 3 && <Step3 d={d} set={set} errors={errors} colors={colors} />}
              {step === 4 && <Step4 d={d} set={set} errors={errors} groups={groups} />}
              {step === 5 && <Step5 d={d} set={set} errors={errors} />}
              {step === 6 && <Step6 q={q} />}

              <div className={s.nav}>
                {step > 1 ? (
                  <button type="button" className={s.back} onClick={() => back(`/premium/quiz/${step - 1}`)}>
                    ← Назад
                  </button>
                ) : (
                  <Link href="/premium" onNavigate={leave} className={s.back}>
                    ← Назад
                  </Link>
                )}
                <div className={s.navRight}>
                  {(step === 3 || step === 6) && (
                    <button type="button" className={s.skip} onClick={() => next(true)} disabled={busy}>
                      Пропустить
                    </button>
                  )}
                  <button type="button" className={s.next} onClick={() => next()} disabled={busy}>
                    {step === 6 ? 'Продолжить →' : 'Далее →'}
                  </button>
                </div>
              </div>
            </>
          )
        )}
      </div>
    </div>
  );
}

function Option({ id, on, onClick, children }: { id?: string; on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button id={id} type="button" aria-pressed={on} className={`${s.option} ${on ? s.optionOn : ''}`} onClick={onClick}>
      {children}
    </button>
  );
}

type StepProps = { d: PremiumAnswers; set: (p: PremiumAnswers) => void; errors: Errors };
const num = (v: string) => Number(v.replace(/\D/g, '')) || null;

function Step1({ d, set, errors }: StepProps) {
  return (
    <>
      <div className={s.section} style={{ paddingTop: 36 }}>
        <div className={s.options} role="group" aria-label="Для кого подбираем" aria-describedby={describedBy('gender', errors.gender)}>
          <Option id={fieldId('gender')} on={d.gender === 'female'} onClick={() => set({ gender: 'female' })}>
            Женский
          </Option>
          <Option on={d.gender === 'male'} onClick={() => set({ gender: 'male' })}>
            Мужской
          </Option>
        </div>
        <FieldError s={s} name="gender" error={errors.gender} />
      </div>
      <div className={`${s.sectionTight} ${s.grid2}`}>
        <Field s={s} name="name" label="Имя" error={errors.name}>
          <input {...inputProps('name', errors.name)} className={s.input} value={d.name ?? ''} onChange={(e) => set({ name: e.target.value || null })} autoComplete="given-name" maxLength={60} />
        </Field>
        <Field s={s} name="age" label="Возраст" error={errors.age}>
          <input {...inputProps('age', errors.age)} className={s.input} inputMode="numeric" value={d.age ?? ''} onChange={(e) => set({ age: num(e.target.value) })} />
        </Field>
      </div>
    </>
  );
}

function Step2({ d, set, errors }: StepProps) {
  const [chart, setChart] = useState(false);
  const body = bodyTypeOf(d.sizeTop, d.sizeBottom);
  return (
    <>
      <div className={`${s.section} ${s.grid2}`}>
        <Field s={s} name="heightCm" label="Рост, см" error={errors.heightCm}>
          <input {...inputProps('heightCm', errors.heightCm)} className={s.input} inputMode="numeric" value={d.heightCm ?? ''} onChange={(e) => set({ heightCm: num(e.target.value) })} />
        </Field>
        <Field s={s} name="weightKg" label="Вес, кг" error={errors.weightKg}>
          <input {...inputProps('weightKg', errors.weightKg)} className={s.input} inputMode="numeric" value={d.weightKg ?? ''} onChange={(e) => set({ weightKg: num(e.target.value) })} />
        </Field>
      </div>
      <div className={`${s.sectionTight} ${s.grid3}`}>
        {(
          [
            ['sizeTop', 'Размер верха', SIZES],
            ['sizeBottom', 'Размер низа', SIZES],
            ['sizeShoes', 'Размер обуви (российский)', SHOE_SIZES, SHOE_HINT],
          ] as const
        ).map(([key, label, opts, hint]) => (
          <Field key={key} s={s} name={key} label={label} hint={hint} error={errors[key]}>
            <select {...inputProps(key, errors[key], Boolean(hint))} className={s.select} value={d[key] ?? ''} onChange={(e) => set({ [key]: e.target.value || null } as PremiumAnswers)}>
              <option value="">{key === 'sizeShoes' ? 'Не указывать' : 'Выберите размер'}</option>
              {opts.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
          </Field>
        ))}
      </div>
      <div className={s.sectionTight}>
        <button type="button" className={s.dashed} onClick={() => setChart((v) => !v)} aria-expanded={chart}>
          Не знаю свой размер
        </button>
      </div>
      {chart && (
        <div className={s.sectionTight}>
          <div className={s.hint}>
            Ориентир по обхвату груди: XS — 86, S — 88, M — 92, L — 96, XL — 100, XXL — 104, XXXL — 108 см. Если между размерами — берите больший.
          </div>
        </div>
      )}
      {body && (
        <div className={s.sectionTight}>
          <div className={s.hint}>
            Предварительный тип фигуры: <b>{body}</b>
          </div>
        </div>
      )}
    </>
  );
}

function Step3({ d, set, errors, colors }: StepProps & Pick<Lists, 'colors'>) {
  const ct = colorTypeOf(d.skinTone, d.hair);
  const row = (label: string, key: 'skinTone' | 'hair' | 'eyes', opts: [string, string][]) => (
    <div className={s.question} role="group" aria-label={label}>
      <p className={s.questionLabel}>{label}</p>
      <div className={s.options}>
        {opts.map(([v, l]) => (
          <Option key={v} on={d[key] === v} onClick={() => set({ [key]: v } as PremiumAnswers)}>
            {l}
          </Option>
        ))}
      </div>
    </div>
  );
  return (
    <>
      <div className={s.section}>
        <DressColor s={s} d={d} set={set} errors={errors} colors={colors} />
      </div>
      <div className={s.section}>
        <h2 className={s.subhead}>Ваш цветотип — по желанию</h2>
        <p className={s.fieldHint}>Несколько простых вопросов помогут подобрать подходящую палитру.</p>
      </div>
      <div className={s.sectionTight}>
        {row('Подтон кожи', 'skinTone', [['warm', 'Тёплый'], ['cold', 'Холодный']])}
        {row('Естественный цвет волос', 'hair', [['light', 'Светлые'], ['dark', 'Тёмные']])}
        {row('Цвет глаз', 'eyes', [['light', 'Светлые'], ['dark', 'Тёмные']])}
      </div>
      {ct && (
        <div className={s.sectionTight}>
          <div className={`${s.hint} ${s.hintSolid}`}>
            Ваш цветотип: <b>{COLOR_TYPES[ct].label}</b> · используем его для подбора подходящих цветов одежды.
          </div>
        </div>
      )}
    </>
  );
}

/** «Где вы работаете?» — карточки групп специальностей; подпись — специальности группы. */
function Step4({ d, set, errors, groups }: StepProps & Pick<Lists, 'groups'>) {
  const selected = d.specialtyGroupIds ?? [];
  const toggle = (id: string) => set({ specialtyGroupIds: selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id] });
  return (
    <div className={s.section}>
      {!groups.length && <DictRetry s={s} what="список мест работы" />}
      <div className={s.cards} role="group" aria-label="Где вы работаете" aria-describedby={describedBy('specialtyGroupIds', errors.specialtyGroupIds)}>
        {groups.map((g, i) => {
          const on = selected.includes(g.id);
          return (
            <button key={g.id} id={i ? undefined : fieldId('specialtyGroupIds')} type="button" aria-pressed={on} className={`${s.card} ${on ? s.cardOn : ''}`} onClick={() => toggle(g.id)}>
              <b>{g.name}</b>
              <span>{g.specialties.map((sp) => sp.name).join(', ') || '—'}</span>
            </button>
          );
        })}
      </div>
      <FieldError s={s} name="specialtyGroupIds" error={errors.specialtyGroupIds} />
    </div>
  );
}

function Step5({ d, set, errors }: StepProps) {
  return (
    <div className={s.section}>
      <div className={s.budget} role="radiogroup" aria-label="Бюджет на капсулу" aria-invalid={errors.budgetRange ? true : undefined} aria-describedby={describedBy('budgetRange', errors.budgetRange)}>
        {PREMIUM_BUDGETS.map((b, i) => (
          <button key={b.id} id={i ? undefined : fieldId('budgetRange')} type="button" role="radio" aria-checked={d.budgetRange === b.id} className={`${s.card} ${d.budgetRange === b.id ? s.cardOn : ''}`} onClick={() => set({ budgetRange: b.id })}>
            {b.label}
          </button>
        ))}
      </div>
      <FieldError s={s} name="budgetRange" error={errors.budgetRange} />
    </div>
  );
}

/** Фото — только после входа и с отдельным согласием, как в обычной анкете; хранятся в профиле. */
function Step6({ q }: { q: ReturnType<typeof usePremiumQuiz> }) {
  const [consent, setConsent] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (q.authed) api<Record<string, boolean>>('/me/consents').then((c) => setConsent(c.photos)).catch(() => setConsent(false));
  }, [q.authed]);

  const canUpload = Boolean(q.authed && consent);
  const max = Math.min(PHOTO_SLOTS, MAX_PROFILE_PHOTOS);
  return (
    <>
      <div className={s.section}>
        <div className={s.photos}>
          {q.photos.slice(0, max).map((p) => (
            <div key={p.id} className={s.photo}>
              <img src={p.url} alt="Ваше фото" />
              <button
                type="button"
                aria-label="Удалить фото"
                onClick={async () => {
                  setError(null);
                  try {
                    q.setPhotos((await api<{ photos: typeof q.photos }>(`/me/photos/${p.id}`, undefined, 'DELETE')).photos);
                  } catch (err) {
                    setError(isApiError(err) ? err.message : 'Не получилось удалить фото — попробуйте ещё раз');
                  }
                }}
              >
                ×
              </button>
            </div>
          ))}
          {q.photos.length < max && (
            <button type="button" className={s.addPhoto} disabled={!canUpload || busy} onClick={() => input.current?.click()}>
              <i aria-hidden>+</i>
              {busy ? 'Загружаем…' : 'Добавить фото'}
            </button>
          )}
        </div>
        <input
          ref={input}
          type="file"
          accept={PHOTO_ACCEPT}
          hidden
          onChange={async (e) => {
            const original = e.target.files?.[0];
            e.target.value = '';
            if (!original) return;
            setBusy(true);
            setError(null);
            try {
              const file = await preparePhoto(original);
              if (file.size > PHOTO_MAX_MB * 1048576) return setError(PHOTO_TOO_BIG);
              const form = new FormData();
              form.append('file', file);
              const res = await api<{ photos: typeof q.photos }>('/me/photos', form);
              q.setPhotos(res.photos);
            } catch (err) {
              setError(isApiError(err) ? err.message : 'Не удалось загрузить фото');
            } finally {
              setBusy(false);
            }
          }}
        />
      </div>
      <p className={s.note}>
        {q.photos.length}/{max} фото · можно продолжить и с одной фотографией.
      </p>
      {q.who === 'unknown' ? (
        <div className={s.hint}>Сейчас фото не загрузить — нажмите «Пропустить», а позже добавьте их в профиле.</div>
      ) : !q.authed ? (
        <div className={s.hint}>
          Фото хранятся в профиле — <Link href="/login?next=/premium/quiz/6">войдите</Link>, чтобы добавить их, или нажмите «Пропустить».
        </div>
      ) : consent === false ? (
        <label className={s.consent}>
          <input
            type="checkbox"
            onChange={async (e) => {
              const box = e.target;
              if (!box.checked) return;
              setError(null);
              try {
                setConsent((await api<Record<string, boolean>>('/me/consents', { type: 'photos', granted: true })).photos);
              } catch (err) {
                // Оставшаяся галочка обещала бы, что согласие принято
                box.checked = false;
                setError(isApiError(err) ? err.message : 'Не получилось сохранить согласие — попробуйте ещё раз');
              }
            }}
          />
          <span>
            Согласен на обработку и хранение моих фото для подбора одежды по{' '}
            <a href="/legal/photos" target="_blank" rel="noreferrer">
              условиям
            </a>
            . Фото видны только мне; удалить их можно в профиле.
          </span>
        </label>
      ) : null}
      {error && <p className={s.error}>{error}</p>}
    </>
  );
}

/** Шаг 7 — «Всё выглядит верно?» (кадр .Premium-Quiz-7): сводка ответов и «Создать мой профиль». */
export function PremiumReview({ groups, colors }: Lists) {
  const router = useRouter();
  const q = usePremiumQuiz();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Не удалось именно создание профиля: тогда «Повторить» повторяет его, а не только отправку ответов */
  const [failed, setFailed] = useState(false);
  const heading = useStepHeading();
  const left = useLeft();
  const a = q.answers;
  const ct = colorTypeOf(a.skinTone, a.hair);
  const years = (n: number) => (n % 10 === 1 && n % 100 !== 11 ? 'год' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'года' : 'лет');
  const work = groups.filter((g) => a.specialtyGroupIds?.includes(g.id)).map((g) => g.name);
  // Без справочника о месте работы известно только, сколько отмечено
  const cards: { title: string; value: string; step?: number }[] = [
    { title: 'Имя', value: [a.name, a.gender === 'female' ? 'Женский' : a.gender === 'male' ? 'Мужской' : null, a.age ? `${a.age} ${years(a.age)}` : null].filter(Boolean).join(' · '), step: 1 },
    { title: 'Параметры', value: [a.heightCm && `${a.heightCm} см`, a.weightKg && `${a.weightKg} кг`].filter(Boolean).join(' · '), step: 2 },
    { title: 'Размер', value: [a.sizeTop && `Верх: ${a.sizeTop}`, a.sizeBottom && `Низ: ${a.sizeBottom}`, a.sizeShoes && `Обувь: ${a.sizeShoes}`].filter(Boolean).join(' · '), step: 2 },
    { title: 'Тип фигуры', value: bodyTypeOf(a.sizeTop, a.sizeBottom) ?? '' },
    { title: 'Цвет формы', value: dressText(a.dressCode, colors.filter((c) => a.dressColorIds?.includes(c.id)).map((c) => c.name)) ?? 'Не указан', step: 3 },
    { title: 'Цветотип', value: ct ? COLOR_TYPES[ct].label : '', step: 3 },
    { title: 'Профессия', value: work.join(', ') || (a.specialtyGroupIds?.length ? `Отмечено: ${a.specialtyGroupIds.length}` : ''), step: 4 },
    { title: 'Бюджет', value: PREMIUM_BUDGETS.find((b) => b.id === a.budgetRange)?.label ?? '', step: 5 },
    { title: 'Фотографии', value: q.authed ? `${q.photos.length} фото` : 'Без фото', step: 6 },
  ];

  async function finish() {
    setError(null);
    if (q.who !== 'unknown' && !premiumCompleteSchema.safeParse(a).success) {
      setError('Заполните пол, рост и размер верха, место работы и бюджет — без них капсулу не собрать.');
      return;
    }
    setBusy(true);
    // Пока сервер не сказал, кто перед нами, анкету не завершаем: у вошедшего она уже может быть
    if (q.who === 'unknown') await q.retry();
    else {
      const r = await q.save({}, true);
      if (left.current) return;
      if (r.ok) return router.push('/premium/quiz/done');
      if (q.who === 'expired') return router.push('/login?next=/premium/quiz/7');
      setFailed(true);
    }
    setBusy(false);
  }

  return (
    <div className={s.quiz} style={{ paddingTop: 48 }}>
      <div className={s.reviewWrap}>
        <span className={s.eyebrow}>ВАШИ ДАННЫЕ</span>
        <h1 ref={heading} tabIndex={-1} className={s.title} style={{ marginTop: 16 }}>
          Всё выглядит верно?
        </h1>
        <p className={s.lead} style={{ marginTop: 16 }}>
          Проверьте профиль - любой блок можно изменить отдельно.
        </p>
        <QuizNotice s={s} q={q} base="/premium/quiz" at={7} fields={PREMIUM_FIELDS} onRetry={failed ? finish : undefined} />
        {(!groups.length || !colors.length) && <DictRetry s={s} what="названия мест работы и цветов" />}
        {!q.ready && <QuizLoading s={s} />}
        {q.conflict ? (
          <QuizConflict s={s} q={q} />
        ) : (
          q.ready && (
            <>
              <div className={s.summary}>
                {cards.map((c) => (
                  <div key={c.title} className={s.summaryCard}>
                    <div className={s.summaryHead}>
                      <b>{c.title}</b>
                      {c.step && <Link href={`/premium/quiz/${c.step}`}>Изменить</Link>}
                    </div>
                    <p>{c.value || '—'}</p>
                  </div>
                ))}
              </div>
              {error && <p className={s.error}>{error}</p>}
              <div className={s.reviewNav}>
                <button type="button" className={s.next} onClick={finish} disabled={busy}>
                  {q.who === 'unknown' ? 'Повторить' : 'Создать мой профиль →'}
                </button>
              </div>
            </>
          )
        )}
      </div>
    </div>
  );
}
