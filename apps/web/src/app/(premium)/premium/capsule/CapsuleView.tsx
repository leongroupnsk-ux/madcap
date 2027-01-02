'use client';

import { formatRub, plural } from '@aesculap/shared/format';
import { ONE_SIZE } from '@aesculap/shared/sizes';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { PremiumLogo } from '@/components/premium/PremiumLogo';
import s from '@/components/premium/premium.module.css';
import { QuizConflict } from '@/components/quiz/parts';
import { readChoice, usePremiumQuiz, writeChoice, type CapsuleChoice } from '@/components/premium/usePremiumQuiz';
import { SupportContacts } from '@/components/support/Support';
import { useEscape } from '@/components/ui';
import { BRAND } from '@/lib/brand';
import { api, isApiError } from '@/lib/api';
import x from './capsule.module.css';
import { LeadModal } from './LeadModal';
import { imgSet, type ImageSet } from '@/lib/image';

export type Item = {
  slot: string; slotLabel: string; productId: string; variantId: string; slug: string; title: string; brand: string;
  color: string; colorHex: string; size: string; heightRange: string | null; notes: string[]; price: number; oldPrice: number | null; image: string | null; imageSet?: ImageSet | null;
};
export type PremiumCapsule = {
  variantNo: number; variants: number; title: string; note: string; size: string | null;
  items: (Item & { alternatives: Item[] })[]; gaps: { slot: string; slotLabel: string; reason: string; text: string }[]; count: number; total: number; budget: number | null; overBudget: boolean; explanations: string[];
};

const BODY = ['top', 'pants', 'suit', 'dress'];
const STEP = 189; // ширина карточки 177 + зазор 12

/** Премиум-капсула (кадр .Premium-capsule): варианты 01–03, замена вещи, итог и «Оставить заявку». */
export function CapsuleView() {
  const q = usePremiumQuiz();
  const [choice, setChoice] = useState<CapsuleChoice>({ variantNo: 1, overrides: {} });
  const [cap, setCap] = useState<PremiumCapsule | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Выбор, который не удалось посчитать: на экране остаётся прежняя капсула, по ней можно оставить заявку */
  const [failed, setFailed] = useState<{ text: string; choice: CapsuleChoice } | null>(null);
  const [loading, setLoading] = useState(true);
  const [replace, setReplace] = useState<(Item & { alternatives: Item[] }) | null>(null);
  const [lead, setLead] = useState(false);
  const track = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });

  useEffect(() => setChoice(readChoice()), []);

  const update = (c: CapsuleChoice) => {
    setChoice(c);
    writeChoice(c);
  };
  /** По какому выбору и ответам собрана капсула на экране */
  const shown = useRef<{ choice: CapsuleChoice; answers: typeof q.answers } | null>(null);
  /** Ответ на прежний выбор может прийти позже нового */
  const last = useRef(0);
  const load = useCallback(
    async (c: CapsuleChoice) => {
      const n = ++last.current;
      setLoading(true);
      setError(null);
      setFailed(null);
      try {
        const res = await api<PremiumCapsule>('/premium/capsule', { answers: q.answers, variantNo: c.variantNo, overrides: c.overrides[c.variantNo] ?? {} });
        if (n !== last.current) return;
        setCap(res);
        // Вариантов стало меньше, и сервер показал другой: замены покупателя переходят к нему, иначе их не увидит менеджер
        const got = res.variantNo === c.variantNo ? c : { variantNo: res.variantNo, overrides: { ...c.overrides, [res.variantNo]: c.overrides[c.variantNo] ?? c.overrides[res.variantNo] ?? {} } };
        shown.current = { choice: got, answers: q.answers };
        if (got !== c) update(got);
      } catch (e) {
        if (n !== last.current) return;
        const text = isApiError(e) ? e.message : 'Нет связи с сервером';
        // Возвращаем выбор, по которому собрана капсула на экране: иначе в заявку ушла бы вещь, которой покупатель не видит
        if (shown.current?.answers === q.answers) {
          setFailed({ text, choice: c });
          update(shown.current.choice);
        } else setError(text);
      } finally {
        if (n === last.current) setLoading(false);
      }
    },
    [q.answers],
  );

  useEffect(() => {
    if (q.conflict) return;
    if (shown.current?.choice === choice && shown.current.answers === q.answers) return;
    if (q.ready && q.completed) void load(choice);
    else if (q.ready) setLoading(false);
  }, [q.ready, q.completed, q.conflict, choice, load]);

  const pickVariant = (n: number) => update({ ...choice, variantNo: n });
  const choose = ({ slot, variantId }: Item) => {
    // Костюм и платье закрывают и верх, и низ: прежний выбор на этих местах с ними не уживается, и наоборот
    const drop = !BODY.includes(slot) ? [] : slot === 'top' || slot === 'pants' ? ['suit', 'dress'] : BODY;
    const cur = Object.fromEntries(Object.entries(choice.overrides[choice.variantNo] ?? {}).filter(([k]) => !drop.includes(k)));
    update({ ...choice, overrides: { ...choice.overrides, [choice.variantNo]: { ...cur, [slot]: variantId } } });
    setReplace(null);
  };

  const syncEdges = () => {
    const el = track.current;
    if (el) setEdges({ start: el.scrollLeft <= 4, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 4 });
  };
  useEffect(syncEdges, [cap]);
  const scroll = (dir: 1 | -1) => track.current?.scrollBy({ left: dir * STEP, behavior: 'smooth' });

  const header = (
    <header className={`${s.container} ${s.capHeader}`}>
      <PremiumLogo />
      <Link href="/" className={s.monoLink}>
        НАЗАД НА САЙТ →
      </Link>
    </header>
  );
  const footer = (
    <footer className={`${s.container} ${s.capFooter}`}>
      <span>Медицинская одежда для светлого будущего</span>
      <SupportContacts className={s.capSupport} />
      <span>— {BRAND.name}</span>
    </footer>
  );

  // Чьи ответы брать — тех, что в аккаунте, или только что данные на этом устройстве: от этого зависит капсула и заявка
  if (q.conflict)
    return (
      <div className={s.quizBg} style={{ minHeight: '100svh' }}>
        {header}
        <div className={s.container}>
          <QuizConflict s={s} q={q} />
        </div>
        {footer}
      </div>
    );
  if (!q.ready || (loading && !cap)) return <div className={s.quizBg} style={{ minHeight: '100svh' }}>{header}</div>;

  if (!q.completed || error || !cap || !cap.items.length) {
    // Сбой — не «пройдите анкету заново»: о ней мы сейчас просто не знаем
    const lost = q.completed ? Boolean(error) : q.who === 'unknown' || Boolean(q.problem?.offline);
    const expired = !q.completed && q.who === 'expired';
    return (
      <div className={s.quizBg} style={{ minHeight: '100svh' }}>
        {header}
        <div className={s.container}>
          <div className={s.emptyState}>
            <span className={s.eyebrow}>ПЕРСОНАЛЬНАЯ КАПСУЛА</span>
            <h1 className={s.title}>{lost ? 'Не получилось загрузить' : expired ? 'Сессия закончилась' : !q.completed ? 'Сначала пройдите анкету' : 'Пока не из чего собрать'}</h1>
            <p className={s.lead}>
              {lost
                ? `${(error ?? 'Нет связи с сервером').replace(/\.$/, '')}. Ваши ответы на месте.`
                : expired
                ? 'Войдите, чтобы увидеть капсулу: ваши ответы хранятся в аккаунте.'
                : !q.completed
                ? 'Семь коротких шагов — и мы соберём капсулу из премиальной коллекции под ваш размер, цвет и бюджет.'
                : 'В премиальной коллекции сейчас нет вещей в вашем размере. Измените параметры или загляните позже.'}
            </p>
            {lost ? (
              <button type="button" className={s.btn} onClick={() => (error ? load(choice) : q.retry())}>
                повторить
              </button>
            ) : expired ? (
              <Link href="/login?next=/premium/capsule" className={s.btn}>
                войти <span className={s.arrow}>→</span>
              </Link>
            ) : (
              <Link href={q.completed ? '/premium/quiz/7' : '/premium/quiz/1'} className={s.btn}>
                {q.completed ? 'изменить анкету' : 'пройти анкету'} <span className={s.arrow}>→</span>
              </Link>
            )}
            {/* За общим компьютером может быть уже другой человек */}
            {expired && (
              <Link href="/premium/quiz/1" className={s.monoLink}>
                пройти анкету заново
              </Link>
            )}
          </div>
        </div>
        {footer}
      </div>
    );
  }

  const nums = Array.from({ length: cap.variants }, (_, i) => i + 1);
  const meta = `${cap.count} ${plural(cap.count, 'вещь', 'вещи', 'вещей')}${cap.size ? `     ·     Размер ${cap.size}` : ''}`;
  return (
    <div className={s.quizBg}>
      {header}
      <div className={`${s.container} ${s.capBody}`}>
        <div className={s.preview}>
          <img src="/design/premium/capsule-preview.webp" alt="Образ из премиальной капсулы" />
        </div>
        <div className={s.capContent}>
          <div className={s.capTop}>
            <div className={s.capIntro}>
              <div>
                <span className={s.eyebrow}>ПЕРСОНАЛЬНАЯ КАПСУЛА</span>
                <h1 className={s.capTitle}>
                  Ваши вещи
                  <br />
                  работают вместе.
                </h1>
              </div>
              <p className={s.capLead}>Продуманные сочетания для вашего комфорта, уверенности и профессионального образа.</p>
            </div>
            <div className={s.variants}>
              <span>
                Вариант {String(cap.variantNo).padStart(2, '0')} / {String(cap.variants).padStart(2, '0')}
              </span>
              <div className={s.variantRow}>
                <div className={s.variantNums} role="group" aria-label="Варианты капсулы">
                  {nums.map((n) => (
                    <button key={n} type="button" aria-pressed={n === cap.variantNo} className={`${s.variantNum} ${n === cap.variantNo ? s.variantOn : ''}`} onClick={() => pickVariant(n)}>
                      {String(n).padStart(2, '0')}
                    </button>
                  ))}
                </div>
                {cap.variants > 1 && (
                  <button type="button" className={s.rebuild} onClick={() => pickVariant((cap.variantNo % cap.variants) + 1)}>
                    Показать
                    <br />другой вариант
                  </button>
                )}
              </div>
            </div>
          </div>
          <div className={s.capName}>
            <h2>{cap.title}</h2>
            <p style={{ whiteSpace: 'pre-wrap' }}>
              {meta}
              {cap.note && (
                <>
                  {'     ·     '}
                  <span>{cap.note}</span>
                </>
              )}
            </p>
          </div>
          {failed && (
            <div className={s.banner} role="alert" style={{ margin: '0 0 16px' }}>
              <span>Капсула пока прежняя. {failed.text}</span>
              <button type="button" onClick={() => update(failed.choice)}>
                Повторить
              </button>
            </div>
          )}
          <div className={s.row} aria-busy={loading}>
            <button type="button" className={`${s.navBtn} ${s.navPrev}`} onClick={() => scroll(-1)} disabled={edges.start} aria-label="Назад">
              <img src="/design/premium/arrow-left.svg" width={20} height={20} alt="" />
            </button>
            <div className={s.track} ref={track} onScroll={syncEdges}>
              {cap.items.map((it) => (
                <ProductCard key={it.slot} item={it} onReplace={it.alternatives.length ? () => setReplace(it) : undefined} />
              ))}
            </div>
            {!edges.end && <div className={s.fade} />}
            <button type="button" className={`${s.navBtn} ${s.navNext}`} onClick={() => scroll(1)} disabled={edges.end} aria-label="Вперёд">
              <img src="/design/premium/arrow-left.svg" width={20} height={20} alt="" />
            </button>
          </div>
          {cap.gaps.length > 0 && (
            <ul className={x.gaps} aria-label="Чего нет в капсуле">
              {cap.gaps.map((g) => (
                <li key={g.slot}>
                  <b>{g.slotLabel}</b> — {g.text.charAt(0).toLocaleLowerCase('ru') + g.text.slice(1)}
                  {g.reason === 'shoe_size' && (
                    <>
                      {' · '}
                      <Link href="/premium/quiz/2">указать размер</Link>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          <div className={s.capFoot}>
            <div className={s.total}>
              <div className={s.totalText}>
                <div>
                  <span>{meta.replace(/ {5}/g, ' ')}</span>
                  <span>Итоговая стоимость</span>
                </div>
                <b>{formatRub(cap.total)}</b>
              </div>
              <div className={s.vline} />
              <button type="button" className={s.btnSilver} onClick={() => setLead(true)}>
                оставить заявку
              </button>
            </div>
            <div className={s.benefits}>
              <span>
                <img src="/design/premium/star.svg" width={16} height={16} alt="" />
                Стильная капсула
              </span>
              <span>
                <img src="/design/premium/refresh.svg" width={16} height={16} alt="" />
                Легко комбинировать
              </span>
              <span>
                <img src="/design/premium/shield.svg" width={16} height={16} alt="" />
                Профессиональное качество
              </span>
            </div>
          </div>
          {cap.overBudget && cap.budget && <p className={s.over}>Сумма выше выбранного бюджета ({formatRub(cap.budget)}) — замените вещи или обсудите с менеджером.</p>}
        </div>
      </div>
      {footer}
      {replace && <ReplaceDialog item={replace} onClose={() => setReplace(null)} onChoose={choose} />}
      {lead && <LeadModal cap={cap} answers={q.answers} overrides={choice.overrides[cap.variantNo] ?? {}} onClose={() => setLead(false)} />}
    </div>
  );
}

/** Карточка вещи капсулы (компонент Frame 1, 285:4098); в окне замены — без ссылки, вся карточка кнопка. */
export function ProductCard({ item, onReplace, asButton }: { item: Item; onReplace?: () => void; asButton?: boolean }) {
  const img = item.image && <img {...imgSet(item.imageSet, '(max-width: 767px) 50vw, 320px', item.image)} alt={item.title} loading="lazy" />;
  return (
    <span className={s.pcard}>
      {asButton ? (
        <span className={s.pcardImg}>{img}</span>
      ) : (
        <Link href={`/product/${item.slug}`} className={s.pcardImg} target="_blank" aria-label={`${item.title} — карточка товара`}>
          {img}
        </Link>
      )}
      <span className={s.pcardBody}>
        <span className={s.pcardSlot}>{item.slotLabel}</span>
        <span className={s.pcardTitle}>{item.title}</span>
        <span className={s.pcardMeta}>{[item.color, item.size === ONE_SIZE ? null : item.size, item.heightRange].filter(Boolean).join(' · ')}</span>
        {item.notes.map((n) => (
          <span key={n} className={x.note}>
            {n}
          </span>
        ))}
        <span className={s.pcardPrice}>
          {formatRub(item.price)}
          {item.oldPrice && item.oldPrice > item.price && <s>{formatRub(item.oldPrice)}</s>}
        </span>
        {onReplace && (
          <button type="button" className={s.replace} onClick={onReplace}>
            ↻ Заменить
          </button>
        )}
      </span>
    </span>
  );
}

function ReplaceDialog({ item, onClose, onChoose }: { item: Item & { alternatives: Item[] }; onClose: () => void; onChoose: (item: Item) => void }) {
  useEscape(onClose);
  return (
    <div className={s.overlay} onClick={onClose}>
      <div className={s.dialog} role="dialog" aria-modal="true" aria-label={`Заменить: ${item.slotLabel}`} onClick={(e) => e.stopPropagation()}>
        <div className={s.dialogHead}>
          <div>
            <span className={s.eyebrow}>ЗАМЕНА · {item.slotLabel.toUpperCase()}</span>
            <h2>Выберите другую вещь</h2>
          </div>
          <button type="button" className={`${s.close} ${s.closeLight}`} onClick={onClose} aria-label="Закрыть">
            <img src="/design/premium/plus.svg" width={15.5} height={15.5} alt="" />
          </button>
        </div>
        <div className={s.altGrid}>
          {item.alternatives.map((a) => (
            <button key={a.variantId} type="button" className={s.altCard} onClick={() => onChoose(a)} aria-label={`Выбрать ${a.title}, ${a.color}`}>
              <ProductCard item={a} asButton />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
