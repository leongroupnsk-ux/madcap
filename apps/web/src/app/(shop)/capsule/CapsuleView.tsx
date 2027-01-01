'use client';

import { formatRub, plural } from '@aesculap/shared/format';
import { SHOE_SIZES } from '@aesculap/shared/sizes';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Alert, Modal } from '@/components/ui';
import { api, isApiError } from '@/lib/api';
import { lastVariant, rememberVariant } from '@/lib/capsule';
import { addCapsule, capsuleInCart, onCartChange } from '@/lib/cart';
import { imgSet, type ImageSet } from '@/lib/image';
import { GOALS, reachGoal } from '@/lib/metrika';
import c from './capsule.module.css';

type GapReason = 'budget' | 'color' | 'height' | 'shoe_size' | 'none' | 'deleted';
type Item = {
  slot: string; slotLabel: string; pinned: boolean; unavailable: boolean; notes: string[];
  /** Пустое место: почему и не появилась ли подходящая вещь после сборки */
  gap: { reason: GapReason; appeared: boolean } | null;
  /** onSite — у товара есть страница: у снятого с витрины её нет, у раскупленного есть */
  product: { id: string; slug: string; onSite: boolean; title: string; brand: string; image: string | null; imageSet?: ImageSet | null } | null;
  variant: { id: string; size: string; heightRange: string | null; color: string; colorHex: string; price: number; oldPrice: number | null; stock: number } | null;
};
type Kind = 'pair' | 'suit' | 'dress';
export type CapsuleData = {
  variantNo: number; variants: number[]; variantInfo: { no: number; color: string | null; hex: string | null; kind: Kind | null }[];
  items: Item[]; count: number; total: number; budget: number | null; overBudget: boolean; explanations: string[]; askDressCode: boolean; notice: string | null;
};
type Alt = { productId: string; variantId: string; title: string; brand: string; slug: string; image: string | null; imageSet?: ImageSet | null; color: string; colorHex: string; size: string; heightRange: string | null; price: number; notes: string[] };

const KIND: Record<Kind, string> = { pair: 'верх и низ', suit: 'костюм', dress: 'платье' };
const GAP: Record<GapReason, string> = {
  budget: 'Не вошло в ваш бюджет.',
  color: 'В цвете, который задаёт клиника, вашего размера сейчас нет.',
  height: 'Ваш размер есть, но не на ваш рост.',
  shoe_size: 'Укажите размер обуви — без него пару не подобрать.',
  none: 'В вашем размере сейчас нет.',
  deleted: 'Вещь убрали из каталога.',
};
/** Места, где вещь ищут по размеру: шапочка и аксессуар — единого размера */
const SIZED = new Set(['top', 'pants', 'suit', 'dress', 'gown', 'shoes']);
const shoes = (size: string) => (/^\d/.test(size) ? `RU ${size}` : size);

/** chosen — вариант назван в адресе; иначе открываем тот, что смотрели последним */
export function CapsuleView({ initial, chosen }: { initial: CapsuleData; chosen: boolean }) {
  const [cap, setCap] = useState(initial);
  const [replace, setReplace] = useState<{ item: Item; alts: Alt[] } | null>(null);
  // До первого ответа кнопки не работают: после «Назад» страница приходит из памяти браузера и показывает прежние вещи
  const [busy, setBusy] = useState<string | null>('open');
  const [error, setError] = useState<string | null>(null);
  const [cart, setCart] = useState<'none' | 'same' | 'other'>('none');
  /** Для экранного диктора: кнопка «Добавить капсулу» молча сменилась ссылкой */
  const [added, setAdded] = useState(false);
  const notice = useRef<HTMLParagraphElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  const inStock = cap.items.filter((i) => i.variant && !i.unavailable);
  const ids = inStock.map((i) => i.variant!.id).join();
  useEffect(() => {
    const update = () => setCart(ids ? capsuleInCart(ids.split(',')) : 'none');
    update();
    return onCartChange(update);
  }, [ids]);

  /** Любая правка возвращает капсулу целиком. Кнопка, которую нажали, после неё может исчезнуть — фокус переходит на сообщение */
  const run = async (key: string, fn: () => Promise<CapsuleData>, focus = true) => {
    setError(null);
    setBusy(key);
    try {
      const next = await fn();
      setCap(next);
      rememberVariant(next.variantNo);
      if (focus && next.notice) requestAnimationFrame(() => notice.current?.focus());
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };
  /** Кнопка карточки внизу, а сообщение вверху: без фокуса на нём на телефоне кажется, что кнопка не сработала */
  const fail = (e: unknown) => {
    setError(isApiError(e) ? e.message : 'Нет связи с сервером — попробуйте ещё раз');
    requestAnimationFrame(() => alert.current?.focus());
  };
  const url = (path: string) => `/me/capsule/${cap.variantNo}${path}`;
  const openVariant = (no: number) => run(`v${no}`, () => api<CapsuleData>(`/me/capsule?variant=${no}`));
  useEffect(() => {
    const last = lastVariant();
    const no = chosen || !initial.variants.includes(last) ? initial.variantNo : last;
    void run('open', () => api<CapsuleData>(`/me/capsule?variant=${no}`), false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- один раз при открытии страницы
  }, []);
  const rebuild = () => run('rebuild', () => api<CapsuleData>(`/me/capsule/rebuild?variant=${cap.variantNo}`, {}));
  const fill = (slot: string) => run(slot, () => api<CapsuleData>(url(`/${slot}/fill`), {}));
  const unpin = (slot: string) => run(slot, () => api<CapsuleData>(url(`/${slot}/unpin`), {}));
  const saveShoes = (size: string) => run('shoes', () => api<CapsuleData>(url('/shoe-size'), { size }));
  const choose = async (a: Alt) => {
    const { slot } = replace!.item;
    await run(a.variantId, () => api<CapsuleData>(url(`/${slot}`), { variantId: a.variantId }, 'PUT').finally(() => setReplace(null)));
  };
  const openReplace = async (item: Item) => {
    // Пока список загружается, кнопка выключена и теряет фокус: вернём его после закрытия окна
    opener.current = document.activeElement as HTMLElement | null;
    setError(null);
    setBusy(item.slot);
    try {
      setReplace({ item, alts: await api<Alt[]>(url(`/${item.slot}/alternatives`)) });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };
  const closeReplace = () => {
    setReplace(null);
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  };

  return (
    <section className={`container ${c.page}`}>
      <div className="eyebrow">Персональная капсула</div>
      <h1 className={c.title}>Ваши вещи работают вместе.</h1>

      {cap.variants.length > 1 && (
        <div className={c.variants} role="group" aria-label="Варианты капсулы">
          <span className={c.variantsLabel}>Вариант:</span>
          {cap.variantInfo.map((v) => (
            <button key={v.no} type="button" className={v.no === cap.variantNo ? c.vOn : c.v} onClick={() => openVariant(v.no)} aria-pressed={v.no === cap.variantNo} disabled={busy !== null}>
              {v.hex && <i className={c.dot} style={{ background: v.hex }} aria-hidden />}
              {[v.no, v.color, v.kind && KIND[v.kind]].filter(Boolean).join(' · ')}
            </button>
          ))}
        </div>
      )}

      {cap.askDressCode && (
        <p className={c.ask}>
          Цвет формы задаёт клиника? <Link href="/quiz/3">Укажите его</Link> — верх и низ подберём только в этом цвете.
        </p>
      )}
      {/* Область живая всегда: сообщение, появившееся вместе с ней, экранный диктор не прочитает */}
      <p ref={notice} tabIndex={-1} role="status" className={cap.notice ? c.notice : c.noNotice}>
        {cap.notice}
      </p>
      {error && (
        <div ref={alert} tabIndex={-1} className={c.error}>
          <Alert tone="error">{error}</Alert>
        </div>
      )}

      <div className={c.layout}>
        <div className={c.grid} aria-busy={busy !== null}>
          {cap.items.map((it) => (
            <article key={it.slot} className={c.card} data-slot={it.slot} aria-label={it.slotLabel}>
              <div className={c.slot}>{it.slotLabel}</div>
              {it.product && it.variant ? (
                <>
                  {it.product.onSite ? (
                    <Link href={`/product/${it.product.slug}`} className={c.media} aria-label={[`Открыть ${it.product.title}`, it.unavailable && OUT, it.pinned && PINNED].filter(Boolean).join('. ')}>
                      <Photo it={it} />
                    </Link>
                  ) : (
                    <div className={c.media}>
                      <Photo it={it} />
                    </div>
                  )}
                  <div className={c.body}>
                    <span className={c.brand}>{it.product.brand}</span>
                    {it.product.onSite ? (
                      <Link href={`/product/${it.product.slug}`} className={c.name}>
                        {it.product.title}
                      </Link>
                    ) : (
                      <span className={c.name}>{it.product.title}</span>
                    )}
                    <span className={c.meta}>
                      {it.variant.color} · {it.slot === 'shoes' ? shoes(it.variant.size) : it.variant.size}
                      {it.variant.heightRange && ` · ${it.variant.heightRange}`}
                    </span>
                    {it.notes.map((n) => (
                      <span key={n} className={c.note}>
                        {n}
                      </span>
                    ))}
                    <span className={c.price}>
                      {formatRub(it.variant.price)}
                      {it.variant.oldPrice && <s>{formatRub(it.variant.oldPrice)}</s>}
                    </span>
                    <div className={c.btns}>
                      {it.unavailable && (
                        <button type="button" className={c.choose} onClick={() => fill(it.slot)} disabled={busy !== null}>
                          Подобрать замену
                        </button>
                      )}
                      <button type="button" className={c.replace} onClick={() => openReplace(it)} disabled={busy !== null} aria-label={`Заменить: ${it.product.title}`}>
                        ↻ Заменить
                      </button>
                      {it.pinned && (
                        <button type="button" className={c.unpin} onClick={() => unpin(it.slot)} disabled={busy !== null} aria-label={`Открепить: ${it.product.title}`}>
                          Открепить
                        </button>
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <div className={c.empty}>
                  <p>{it.gap?.appeared ? 'Появилась подходящая вещь.' : it.gap?.reason === 'none' && !SIZED.has(it.slot) ? 'Сейчас нет в наличии.' : GAP[it.gap?.reason ?? 'none']}</p>
                  <div className={c.btns}>
                    {it.gap?.reason === 'shoe_size' ? (
                      <ShoeSize busy={busy !== null} onSave={saveShoes} />
                    ) : it.gap?.appeared ? (
                      <button type="button" className={c.choose} onClick={() => fill(it.slot)} disabled={busy !== null}>
                        Поставить в капсулу
                      </button>
                    ) : it.gap?.reason === 'budget' ? (
                      <button type="button" className={c.replace} onClick={() => openReplace(it)} disabled={busy !== null}>
                        Выбрать вещь
                      </button>
                    ) : SIZED.has(it.slot) && (
                      <Link href={it.gap?.reason === 'color' ? '/quiz/3' : '/quiz/2'} className={c.emptyLink}>
                        {it.gap?.reason === 'color' ? 'Изменить цвета →' : 'Проверить размеры →'}
                      </Link>
                    )}
                  </div>
                </div>
              )}
            </article>
          ))}
        </div>

        <aside className={c.panel} aria-label="Итог по капсуле">
          <div className={c.panelEyebrow}>Почему мы рекомендуем эту капсулу</div>
          <ul className={c.reasons}>
            {cap.explanations.map((e, i) => (
              // Строка о бюджете всегда последняя
              <li key={e} className={cap.overBudget && i === cap.explanations.length - 1 ? c.reasonWarn : undefined}>
                {e}
              </li>
            ))}
          </ul>
          <div className={c.total}>
            <span>
              {cap.count} {plural(cap.count, 'вещь', 'вещи', 'вещей')}
            </span>
            <b data-testid="capsule-total">{formatRub(cap.total)}</b>
          </div>
          {cap.overBudget && <div className={c.overBudget}>Не уложились в бюджет</div>}
          <div className={c.actions}>
            {cart === 'same' ? (
              <Link href="/cart" className={c.addBtn}>
                ✓ Капсула в корзине · перейти
              </Link>
            ) : (
              <button
                type="button"
                className={c.addBtn}
                disabled={!cap.count || busy !== null}
                onClick={() => {
                  addCapsule(inStock.map((i) => ({ variantId: i.variant!.id, price: i.variant!.price })));
                  setAdded(true);
                  void reachGoal(GOALS.capsuleToCart);
                }}
              >
                {cart === 'other' ? 'Заменить капсулу в корзине' : 'Добавить капсулу в корзину'}
              </button>
            )}
            <span role="status" className="visually-hidden">
              {added && cart === 'same' && 'Капсула в корзине'}
            </span>
            <button type="button" className={c.again} onClick={rebuild} disabled={busy !== null}>
              {busy === 'rebuild' ? 'Подбираем…' : 'Подобрать заново'}
            </button>
            <Link href="/quiz/1" className={c.link}>
              Изменить предпочтения →
            </Link>
          </div>
        </aside>
      </div>

      {replace && (
        <Modal eyebrow="Альтернативы" title={`Заменить: ${replace.item.slotLabel.toLowerCase()}`} onClose={closeReplace}>
          {replace.alts.length ? (
            <>
              <p className={c.dialogText}>В вашем размере и в наличии. Выбранная вещь закрепится и останется, даже если подобрать капсулу заново.</p>
              <div className={c.alts}>
                {replace.alts.map((a) => (
                  <article key={a.variantId} className={c.alt}>
                    <div className={c.altMedia}>{a.image && <img {...imgSet(a.imageSet, '(max-width: 767px) 50vw, 200px', a.image)} alt="" />}</div>
                    <div className={c.altBody}>
                      <span className={c.brand}>{a.brand}</span>
                      <span className={c.altName}>{a.title}</span>
                      <span className={c.meta}>
                        {a.color} · {a.size}
                        {a.heightRange && ` · ${a.heightRange}`}
                      </span>
                      {a.notes.map((n) => (
                        <span key={n} className={c.note}>
                          {n}
                        </span>
                      ))}
                      <span className={c.price}>{formatRub(a.price)}</span>
                      <button type="button" className={c.choose} onClick={() => choose(a)} disabled={busy !== null} aria-label={`Выбрать: ${a.title}, ${a.color}`}>
                        Выбрать
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </>
          ) : (
            <p className={c.dialogText}>Других подходящих вещей в вашем размере сейчас нет.</p>
          )}
        </Modal>
      )}
    </section>
  );
}

/** Фото вещи с метками */
/** Метки на фото; они же — в имени ссылки: видимый текст должен в него входить, иначе голосом её не открыть */
const OUT = 'Закончилось';
const PINNED = 'Закреплено';

function Photo({ it }: { it: Item }) {
  const { image, imageSet } = it.product!;
  return (
    <>
      {image && <img {...imgSet(imageSet, '(max-width: 900px) 50vw, 240px', image)} alt="" loading="lazy" />}
      {(it.unavailable || it.pinned) && (
        <span className={c.badges}>
          {it.unavailable && <span className={c.out}>{OUT}</span>} {it.pinned && <span className={c.pin}>{PINNED}</span>}
        </span>
      )}
    </>
  );
}

function ShoeSize({ busy, onSave }: { busy: boolean; onSave: (size: string) => void }) {
  const [size, setSize] = useState('');
  return (
    <form
      className={c.shoe}
      onSubmit={(e) => {
        e.preventDefault();
        if (size) onSave(size);
      }}
    >
      <label>
        Российский размер
        <select value={size} onChange={(e) => setSize(e.target.value)} required>
          <option value="">Выберите</option>
          {SHOE_SIZES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className={c.choose} disabled={busy}>
        Подобрать обувь
      </button>
    </form>
  );
}
