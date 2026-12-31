import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PremiumQuizStep, PremiumReview } from '@/components/premium/PremiumQuizStep';
import s from '@/components/premium/premium.module.css';
import { STEP_NAMES } from '@/components/quiz/labels';
import { serverApi } from '@/lib/server-api';
import type { Dictionaries } from '@/lib/types';

type Props = { params: Promise<{ step: string }> };
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { step } = await params;
  const name = STEP_NAMES[Number(step) - 1];
  return { title: !name ? 'Премиум-анкета' : step === '7' ? `${name} — премиум-анкета` : `Шаг ${step} из 6: ${name.toLowerCase()} — премиум-анкета`, robots: { index: false } };
}

/** Премиум-анкета: шаги 1–6 и шаг 7 — проверка ответов (кадры .Premium-Quiz-1…7) */
export default async function PremiumQuizPage({ params }: Props) {
  const step = Number((await params).step);
  if (!Number.isInteger(step) || step < 1 || step > 7) notFound();
  // Цвета формы на шаге 3, места работы на шаге 4; на проверке нужны и те и другие
  const dict = [3, 4, 7].includes(step) ? (await serverApi<Dictionaries>('/dictionaries')).data : null;
  const lists = { groups: dict?.specialtyGroups ?? [], colors: dict?.colors ?? [] };
  return <div className={s.quizBg}>{step === 7 ? <PremiumReview {...lists} /> : <PremiumQuizStep step={step} {...lists} />}</div>;
}
