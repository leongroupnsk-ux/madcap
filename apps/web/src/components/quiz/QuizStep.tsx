'use client';

import { BUDGETS, COLOR_TYPES, MAX_PROFILE_PHOTOS, PHOTO_ANGLES, QUIZ_STEPS, SHOE_SIZES, SIZES, bodyTypeOf, colorTypeOf, profileUpdateSchema } from '@aesculap/shared';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { BRAND } from '@/lib/brand';
import { Logo } from '@/components/Logo';
import { Button, Modal } from '@/components/ui';
import { api, isApiError } from '@/lib/api';
import { PHOTO_ACCEPT, PHOTO_MAX_MB, PHOTO_TOO_BIG, preparePhoto } from '@/lib/photo';
import type { Dictionaries } from '@/lib/types';
import { DressColor } from './DressColor';
import { SHOE_HINT } from './labels';
import { DictRetry, Field, FieldError, QuizConflict, QuizLoading, QuizNotice, describedBy, fieldId, inputProps } from './parts';
import s from './quiz.module.css';
import { QUIZ_FIELDS, useQuiz, type QuizData } from './useQuiz';
import { useStep, type Errors } from './useStep';

const TITLES = ['Для кого подбираем?', 'Ваши параметры', 'Цвет формы', 'Ваша специальность', 'Сколько вы готовы потратить?', 'Покажите себя'];
const LEADS = [
  'Учитываем посадку и размерную сетку брендов.',
  'Достаточно приблизительных значений — они помогут определить посадку.',
  'От этого зависит, в каких цветах искать верх и низ.',
  'От специальности зависят требования к ткани, крою и обработке. Вы можете выбрать несколько вариантов, но не больше 10.',
  '',
  'Добавьте от 1 до 3 фотографий в полный рост. Они помогут точнее подобрать для вас одежду.',
];
const SIZE_CHART: string[][] = [['42', 'XS', '86', '68', '92'], ['44', 'S', '88', '72', '96'], ['46', 'M', '92', '74', '98'], ['48', 'L', '96', '76', '100'], ['50', 'XL', '100', '80', '104'], ['52', 'XXL', '104', '84', '108'], ['54', 'XXXL', '108', '88', '112']];

export function QuizStep({ step, groups, colors }: { step: number; groups: Dictionaries['specialtyGroups']; colors: Dictionaries['colors'] }) {
  const q = useQuiz();
  const { d, set, errors, busy, next, back, leave, exit, resolve, heading, stuck } = useStep<QuizData>(
    q,
    { step: QUIZ_STEPS[step - 1], server: profileUpdateSchema, fields: QUIZ_FIELDS[step - 1] },
    step === 6 ? '/quiz/review' : `/quiz/${step + 1}`,
    q.authed ? '/account' : '/',
  );

  return (
    <div className={s.wrap}>
      <Link href="/" onNavigate={leave} className={s.logo} aria-label={`${BRAND.name} — на главную`}>
        <Logo size={20} />
      </Link>
      {/* Счётчик «N из 6» идёт по шагу: в макете он застыл на «1 из 6» — ошибка макета (ТЗ §12 п.12). */}
      <div className={s.progressHead}>
        <span>АНКЕТА ПРОФИЛЯ</span>
        <span>{step} из 6</span>
      </div>
      <div className={s.bar} role="progressbar" aria-valuemin={1} aria-valuemax={6} aria-valuenow={step} aria-label="Прогресс анкеты">
        {Array.from({ length: 6 }, (_, i) => (
          <span key={i} className={i < step ? s.filled : undefined} />
        ))}
      </div>
      <div className={s.stepRow}>
        <span>Шаг 0{step}</span>
        <button type="button" onClick={exit} disabled={!q.ready || busy}>
          Сохранить и выйти
        </button>
      </div>
      <h1 ref={heading} tabIndex={-1} className={s.title}>
        {TITLES[step - 1]}
      </h1>
      {LEADS[step - 1] && <p className={s.lead}>{LEADS[step - 1]}</p>}
      <QuizNotice s={s} q={q} base="/quiz" at={step} fields={QUIZ_FIELDS} exit={stuck ? '/' : undefined} />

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
                <button type="button" className={s.back} onClick={() => back(`/quiz/${step - 1}`)}>
                  ← Назад
                </button>
              ) : (
                <Link href="/" onNavigate={leave} className={s.back}>
                  ← Назад
                </Link>
              )}
              <div className={s.navRight}>
                {(step === 3 || step === 6) && (
                  <button type="button" className={s.skip} onClick={() => next(true)} disabled={busy}>
                    Пропустить
                  </button>
                )}
                <Button className={s.cta} onClick={() => next()} disabled={busy}>
                  {step === 6 ? 'Продолжить →' : 'Далее →'}
                </Button>
              </div>
            </div>
          </>
        )
      )}
    </div>
  );
}

/** Кнопка-вариант (пилюля) из макета: выбранная — тёмно-зелёная. */
function Option({ id, on, onClick, children }: { id?: string; on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button id={id} type="button" aria-pressed={on} className={`${s.option} ${on ? s.optionOn : ''}`} onClick={onClick}>
      {children}
    </button>
  );
}

type StepProps = { d: QuizData; set: (p: QuizData) => void; errors: Errors };

const num = (v: string) => Number(v.replace(/\D/g, '')) || null;

function Step1({ d, set, errors }: StepProps) {
  return (
    <>
      <div className={s.section}>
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
      <div className={`${s.section} ${s.grid2}`}>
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
            <select {...inputProps(key, errors[key], Boolean(hint))} className={s.select} value={d[key] ?? ''} onChange={(e) => set({ [key]: e.target.value || null })}>
              <option value="">{key === 'sizeShoes' ? 'Не указывать' : 'Выберите размер'}</option>
              {opts.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
          </Field>
        ))}
      </div>
      <div className={s.sectionTight}>
        <button type="button" className={s.sizeBtn} onClick={() => setChart(true)}>
          Не знаю свой размер
        </button>
      </div>
      {body && (
        <div className={s.section}>
          <div className={s.hintBox}>
            Предварительный тип фигуры: <b>{body}</b>
          </div>
        </div>
      )}
      {chart && (
        <Modal eyebrow="Информация" title="Таблица размеров" onClose={() => setChart(false)}>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'center', fontSize: 14 }}>
              <thead>
                <tr>
                  {['Российский', 'Международный', 'Обхват груди, см', 'Обхват талии, см', 'Обхват бёдер, см'].map((h) => (
                    <th key={h} style={{ border: '1px solid var(--c-border-strong)', padding: 8 }}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {SIZE_CHART.map((r) => (
                  <tr key={r[0]}>
                    {r.map((c, i) => (
                      <td key={i} style={{ border: '1px solid var(--c-border-strong)', padding: 8 }}>
                        {c}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Modal>
      )}
    </>
  );
}

function Step3({ d, set, errors, colors }: StepProps & { colors: Dictionaries['colors'] }) {
  const ct = colorTypeOf(d.skinTone, d.hair);
  const row = (label: string, key: 'skinTone' | 'hair' | 'eyes', opts: [string, string][]) => (
    <div className={s.question} role="group" aria-label={label}>
      <p className={s.questionLabel}>{label}</p>
      <div className={s.options}>
        {opts.map(([v, l]) => (
          <Option key={v} on={d[key] === v} onClick={() => set({ [key]: v } as QuizData)}>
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
        <p className={s.subnote}>Несколько простых вопросов помогут подобрать подходящую палитру.</p>
      </div>
      <div className={s.sectionTight}>
        {row('Тон кожи', 'skinTone', [['warm', 'Тёплый'], ['cold', 'Холодный']])}
        {row('Цвет волос', 'hair', [['light', 'Светлые'], ['dark', 'Тёмные']])}
        {row('Цвет глаз', 'eyes', [['light', 'Светлые'], ['dark', 'Тёмные']])}
      </div>
      {ct && (
        <div className={s.section}>
          <div className={s.hintBox}>
            Ваш цветотип: <b>{COLOR_TYPES[ct].label}</b> · используем его для подбора подходящих цветов одежды.
          </div>
        </div>
      )}
    </>
  );
}

function Step4({ d, set, errors, groups }: StepProps & { groups: Dictionaries['specialtyGroups'] }) {
  const selected = d.specialtyIds ?? [];
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState<string | null>(() => groups.find((g) => g.specialties.some((sp) => selected.includes(sp.id)))?.id ?? null);
  const matches = useMemo(() => {
    const t = term.trim().toLowerCase();
    return t ? groups.map((g) => ({ ...g, specialties: g.specialties.filter((sp) => sp.name.toLowerCase().includes(t)) })).filter((g) => g.specialties.length) : groups;
  }, [groups, term]);
  const toggle = (id: string) => set({ specialtyIds: selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id] });
  const card = (g: (typeof matches)[number], order: number) => {
    const isOpen = open === g.id || term.trim().length > 0;
    const count = g.specialties.filter((sp) => selected.includes(sp.id)).length;
    return (
      <div key={g.id} className={`${s.group} ${isOpen ? s.groupOpen : ''}`} style={{ order }}>
        <button type="button" className={s.groupHead} onClick={() => setOpen(isOpen && !term ? null : g.id)} aria-expanded={isOpen}>
          <span>
            {g.name}
            {count > 0 && ` · ${count}`}
          </span>
          <img src="/design/icons/quiz-chevron.svg" width={16} height={16} alt="" />
        </button>
        {isOpen && (
          <div className={s.groupBody}>
            {g.specialties.map((sp) => (
              <label key={sp.id} className={s.check}>
                <input type="checkbox" checked={selected.includes(sp.id)} onChange={() => toggle(sp.id)} />
                {sp.name}
              </label>
            ))}
          </div>
        )}
      </div>
    );
  };
  if (!groups.length)
    return (
      <>
        <DictRetry s={s} what="список специальностей" />
        <FieldError s={s} name="specialtyIds" error={errors.specialtyIds} />
      </>
    );
  // Как в макете: две независимые колонки (раскрытая группа не растягивает соседнюю), порядок — через одну.
  return (
    <>
      <div className={s.search}>
        <img src="/design/icons/quiz-search.svg" width={20} height={20} alt="" />
        <input {...inputProps('specialtyIds', errors.specialtyIds)} placeholder="Поиск специальности..." value={term} onChange={(e) => setTerm(e.target.value)} aria-label="Поиск специальности" />
        {!term && <span className={s.searchHint}>Например, стоматолог, хирург, ассистент</span>}
      </div>
      <div className={s.groups}>
        <div className={s.groupCol}>{matches.map(card).filter((_, i) => i % 2 === 0)}</div>
        <div className={s.groupCol}>{matches.map(card).filter((_, i) => i % 2 === 1)}</div>
      </div>
      <FieldError s={s} name="specialtyIds" error={errors.specialtyIds} />
    </>
  );
}

function Step5({ d, set, errors }: StepProps) {
  return (
    <div className={s.section}>
      <div className={s.budget} role="radiogroup" aria-label="Бюджет на капсулу" aria-invalid={errors.budgetRange ? true : undefined} aria-describedby={describedBy('budgetRange', errors.budgetRange)}>
        {BUDGETS.map((b, i) => (
          <button key={b.id} id={i ? undefined : fieldId('budgetRange')} type="button" role="radio" aria-checked={d.budgetRange === b.id} className={d.budgetRange === b.id ? s.on : undefined} onClick={() => set({ budgetRange: b.id })}>
            {b.label}
          </button>
        ))}
      </div>
      <FieldError s={s} name="budgetRange" error={errors.budgetRange} />
    </div>
  );
}

const TIPS: [string, string, string][] = [
  ['camera', 'Качество', 'Чёткое, без размытия'],
  ['shirt', 'Одежда', 'Облегающая (леггинсы, футболка, топ)'],
  ['activity', 'Поза', 'Стоя, руки вдоль тела, ноги на ширине плеч'],
  ['sun', 'Освещение', 'Естественное (дневное) или мягкий свет'],
  ['footprints', 'Обувь', 'Босиком или в тонких носках'],
  ['scissors', 'Волосы', 'Убраны (для ракурса «спина»)'],
  ['image', 'Фон', 'Однотонный (белый, серый, бежевый)'],
];
/** Фото-примеры ракурсов из макета — public/design/quiz/angle-*.webp. */
const ANGLE_IMG: Record<string, string> = { front: 'front', side: 'side', back: 'back', three_quarter: 'three-quarter' };

/** Фото — только после входа и с отдельным согласием (ТЗ §5.1, §11). */
function Step6({ q }: { q: ReturnType<typeof useQuiz> }) {
  const [tipsOpen, setTipsOpen] = useState(true);
  const [consent, setConsent] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const nextAngle = PHOTO_ANGLES.map((a) => a.id).find((id) => !q.photos.some((p) => p.angle === id)) ?? 'three_quarter';

  useEffect(() => {
    if (q.authed) api<Record<string, boolean>>('/me/consents').then((c) => setConsent(c.photos)).catch(() => setConsent(false));
  }, [q.authed]);

  return (
    <>
      <div className={s.tipsWrap}>
        <div className={s.tips}>
          <div className={s.tipsHead}>
            <h2>Как сделать хорошее фото</h2>
            <button type="button" className={tipsOpen ? undefined : s.collapsed} onClick={() => setTipsOpen((v) => !v)} aria-expanded={tipsOpen}>
              {tipsOpen ? 'Свернуть' : 'Развернуть'}
              <img src="/design/icons/quiz-chevron-up.svg" width={16} height={16} alt="" />
            </button>
          </div>
          {tipsOpen && (
            <div className={s.tipsGrid}>
              {TIPS.map(([icon, t, h]) => (
                <div key={t} className={s.tip}>
                  <span className={s.tipIcon}>
                    <img src={`/design/icons/quiz-${icon}.svg`} width={icon === 'camera' ? 26.75 : 27} height={icon === 'camera' ? 22.25 : 27} alt="" />
                  </span>
                  <div>
                    <b>{t}</b>
                    <span>{h}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className={s.anglesBlock}>
        <div>
          <h2 className={s.subhead}>Примеры ракурсов</h2>
          <p className={s.subnote}>Сделайте 3 основные фотографии. Четвёртый ракурс — по желанию.</p>
        </div>
        <div className={s.angles}>
          {PHOTO_ANGLES.map((a) => (
            <div key={a.id} className={s.angleCard}>
              <img src={`/design/quiz/angle-${ANGLE_IMG[a.id]}.webp`} width={166} height={253} alt={`Пример ракурса: ${a.label}`} loading="lazy" />
              <b>{a.label}</b>
              <span>{a.hint.replace(', ', ',\n')}</span>
            </div>
          ))}
        </div>
      </div>

      <div className={s.uploadBlock}>
        <h2 className={s.subhead}>Загрузите ваши фото</h2>
        {!q.authed ? (
          <div className={s.hintBox}>
            {q.who === 'guest' ? 'Фото можно добавить после создания профиля — нажмите «Пропустить», а в профиле загрузите позже.' : 'Сейчас фото не загрузить — нажмите «Пропустить», а позже добавьте их в профиле.'}
          </div>
        ) : !consent ? (
          <div className={s.hintBox}>
            <label className={`${s.check} ${s.consent}`}>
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
                . Фото видны только мне; удалить их можно в любой момент в профиле.
              </span>
            </label>
          </div>
        ) : (
          <div className={s.uploads}>
            {q.photos.map((p) => (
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
            {q.photos.length < MAX_PROFILE_PHOTOS && (
              <button type="button" className={s.addPhoto} disabled={busy} onClick={() => input.current?.click()}>
                <i aria-hidden>+</i>
                {busy ? 'Загружаем…' : 'Добавить фото'}
              </button>
            )}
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
                  form.append('angle', nextAngle);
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
        )}
        {error && <p className={s.error}>{error}</p>}
      </div>
    </>
  );
}
