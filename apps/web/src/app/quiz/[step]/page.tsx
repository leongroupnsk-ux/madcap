import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { serverApi } from '@/lib/server-api';
import type { Dictionaries } from '@/lib/types';
import { STEP_NAMES } from '@/components/quiz/labels';
import { QuizStep } from '@/components/quiz/QuizStep';

type Props = { params: Promise<{ step: string }> };
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { step } = await params;
  const name = STEP_NAMES[Number(step) - 1];
  return { title: name ? `Шаг ${step} из 6: ${name.toLowerCase()} — анкета подбора` : 'Анкета подбора' };
}

export default async function QuizStepPage({ params }: Props) {
  const step = Number((await params).step);
  if (!Number.isInteger(step) || step < 1 || step > 6) notFound();
  // Цвета формы на шаге 3, специальности на шаге 4
  const dict = step === 3 || step === 4 ? (await serverApi<Dictionaries>('/dictionaries')).data : null;
  return <QuizStep step={step} groups={dict?.specialtyGroups ?? []} colors={dict?.colors ?? []} />;
}
