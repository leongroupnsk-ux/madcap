'use client';

import type { PremiumAnswers } from '@aesculap/shared';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useAnswers } from '@/lib/useAnswers';

export type Photo = { id: string; angle: string | null; url: string };

const CAPSULE_KEY = 'premium-capsule-v1';

function read<T>(key: string, fallback: T): T {
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(key) ?? '{}') };
  } catch {
    return fallback;
  }
}
function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* приватный режим: ответы живут до закрытия вкладки */
  }
}

/** Выбор в капсуле гостя: текущий вариант и замены по вариантам (слот → вариант товара). */
export type CapsuleChoice = { variantNo: number; overrides: Record<string, Record<string, string>> };
export const readChoice = () => read<CapsuleChoice>(CAPSULE_KEY, { variantNo: 1, overrides: {} });
export const writeChoice = (c: CapsuleChoice) => write(CAPSULE_KEY, c);

/** Какие ответы на каком шаге: по ним ошибка сервера приводит к нужному полю */
export const PREMIUM_FIELDS: (keyof PremiumAnswers)[][] = [
  ['gender', 'name', 'age'],
  ['heightCm', 'weightKg', 'sizeTop', 'sizeBottom', 'sizeShoes'],
  ['dressCode', 'dressColorIds', 'skinTone', 'hair', 'eyes'],
  ['specialtyGroupIds'],
  ['budgetRange'],
  [],
];
const FIELDS = PREMIUM_FIELDS.flat();

/** Премиум-анкета: её можно пройти и без регистрации; у вошедшего ответы хранятся отдельно от профиля, а фото — в нём */
export function usePremiumQuiz() {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const q = useAnswers<PremiumAnswers>({
    key: 'premium-quiz-v1',
    fields: FIELDS,
    load: async () => {
      const r = await api<{ userId: string; answers: PremiumAnswers; completed: boolean }>('/premium/answers');
      void api<{ photos: Photo[] }>('/me/profile').then((p) => setPhotos(p.photos)).catch(() => undefined);
      return r;
    },
    send: async (patch) => (await api<{ completed: boolean }>('/premium/answers', patch, 'PUT')).completed,
  });
  return { ...q, photos, setPhotos };
}
