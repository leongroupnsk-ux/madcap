import { redirect } from 'next/navigation';
import s from '@/components/quiz/quiz.module.css';
import Link from 'next/link';
import { getSessionUserOrFail } from '@/lib/session';
import { EmptyArt } from '@/components/EmptyArt';

export default async function QuizDonePage() {
  const user = await getSessionUserOrFail();
  if (!user) redirect('/quiz/review');
  return (
    <div className={s.done}>
      <div className={s.doneBox}>
        <div className={s.doneArt}>
          <EmptyArt name="capsule" size={176} />
        </div>
        <div className={s.doneEyebrow}>Персональный профиль</div>
        <h1>Ваш персональный профиль готов</h1>
        <p>Мы учли ваши параметры, размер, стиль, цвета и бюджет. Теперь соберём капсулу специально для вас.</p>
        <Link href="/capsule" className={s.doneBtn}>
          Посмотреть капсулу →
        </Link>
      </div>
    </div>
  );
}
