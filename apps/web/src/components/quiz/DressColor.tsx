'use client';

import { DRESS_CODES, type DressCode } from '@aesculap/shared';
import type { Dictionaries } from '@/lib/types';
import { DictRetry, FieldError, FieldHint, describedBy, fieldId, type Css } from './parts';

type Answer = { dressCode?: DressCode | null; dressColorIds?: string[] };

/** Кто выбирает цвет формы: сам покупатель или клиника — тогда отмечают её цвета */
export function DressColor({ s, d, set, errors, colors }: { s: Css; d: Answer; set: (p: Answer) => void; errors: Record<string, string>; colors: Dictionaries['colors'] }) {
  const ids = d.dressColorIds ?? [];
  return (
    <>
      <div className={s.question}>
        <p id="quiz-dress" className={s.questionLabel}>
          Кто выбирает цвет?
        </p>
        <div className={s.dress} role="radiogroup" aria-labelledby="quiz-dress" aria-invalid={errors.dressCode ? true : undefined} aria-describedby={describedBy('dressCode', errors.dressCode)}>
          {(Object.keys(DRESS_CODES) as DressCode[]).map((code, i) => (
            <label key={code} className={`${s.tile} ${d.dressCode === code ? s.tileOn : ''}`}>
              <input
                id={i ? undefined : fieldId('dressCode')}
                type="radio"
                name="dressCode"
                checked={d.dressCode === code}
                // Ответ и цвета уходят вместе: по отдельности они спорили бы с сохранённым раньше
                onChange={() => set({ dressCode: code, dressColorIds: code === 'free' ? [] : ids })}
              />
              {DRESS_CODES[code]}
            </label>
          ))}
        </div>
        <FieldError s={s} name="dressCode" error={errors.dressCode} />
      </div>
      {d.dressCode === 'clinic' && (
        <div className={s.question} role="group" aria-labelledby="quiz-dress-colors" aria-describedby={describedBy('dressColorIds', errors.dressColorIds, true)}>
          <p id="quiz-dress-colors" className={s.questionLabel}>
            Цвета клиники
          </p>
          <FieldHint s={s} name="dressColorIds">
            Верх и низ подберём только в этих цветах
          </FieldHint>
          <FieldError s={s} name="dressColorIds" error={errors.dressColorIds} />
          {colors.length ? (
            <div className={s.colors}>
              {colors.map((c, i) => {
                const on = ids.includes(c.id);
                return (
                  <label key={c.id} className={`${s.tile} ${on ? s.tileOn : ''}`}>
                    <input
                      id={i ? undefined : fieldId('dressColorIds')}
                      type="checkbox"
                      checked={on}
                      onChange={() => set({ dressCode: 'clinic', dressColorIds: on ? ids.filter((x) => x !== c.id) : [...ids, c.id] })}
                    />
                    <i style={{ background: c.hex }} aria-hidden />
                    {c.name}
                  </label>
                );
              })}
            </div>
          ) : (
            <DictRetry s={s} what="цвета" />
          )}
        </div>
      )}
    </>
  );
}
