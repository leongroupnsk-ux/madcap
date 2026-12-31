'use client';

import type { DressCode } from '@aesculap/shared';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useAnswers } from '@/lib/useAnswers';

export type QuizData = {
  gender?: 'female' | 'male' | null;
  name?: string | null;
  age?: number | null;
  heightCm?: number | null;
  weightKg?: number | null;
  sizeTop?: string | null;
  sizeBottom?: string | null;
  sizeShoes?: string | null;
  dressCode?: DressCode | null;
  dressColorIds?: string[];
  skinTone?: 'warm' | 'cold' | null;
  hair?: 'light' | 'dark' | null;
  eyes?: 'light' | 'dark' | null;
  specialtyIds?: string[];
  budgetRange?: string | null;
};
export type Photo = { id: string; angle: string | null; url: string };

/** Какие ответы на каком шаге: по ним ошибка сервера приводит к нужному полю */
export const QUIZ_FIELDS: (keyof QuizData)[][] = [
  ['gender', 'name', 'age'],
  ['heightCm', 'weightKg', 'sizeTop', 'sizeBottom', 'sizeShoes'],
  ['dressCode', 'dressColorIds', 'skinTone', 'hair', 'eyes'],
  ['specialtyIds'],
  ['budgetRange'],
  [],
];
const FIELDS = QUIZ_FIELDS.flat();

/** Анкета подбора: ответы хранятся в профиле покупателя, фото — там же */
export function useQuiz() {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const q = useAnswers<QuizData>({
    key: 'quiz-draft-v1',
    fields: FIELDS,
    load: async () => {
      const p = await api<QuizData & { id: string; photos: Photo[]; quizCompleted: boolean }>('/me/profile');
      setPhotos(p.photos);
      return { userId: p.id, answers: Object.fromEntries(FIELDS.map((k) => [k, p[k]])), completed: p.quizCompleted };
    },
    send: async (patch) => (await api<{ quizCompleted: boolean }>('/me/profile', patch, 'PUT')).quizCompleted,
  });
  return { ...q, photos, setPhotos };
}
