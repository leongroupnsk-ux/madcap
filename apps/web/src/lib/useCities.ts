'use client';

import { useList, useSettled } from './useList';

export type City = { code: number; city: string; region?: string };

/**
 * Подсказки города из справочника СДЭК — только к тому, что набрано сейчас: прежние можно было бы выбрать нажатием или Enter вместо
 * нужного. picked — город, который уже выбран: подсказывать его незачем.
 */
export function useCities(text: string, picked?: string) {
  const typed = text.trim();
  const settled = useSettled(typed, 250);
  return useList<City[]>(typed.length >= 2 && typed !== picked && typed === settled ? `/delivery/cities?q=${encodeURIComponent(typed)}` : null);
}
