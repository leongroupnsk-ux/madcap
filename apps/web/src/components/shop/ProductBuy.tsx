'use client';

import { dateRu, formatRub, plural } from '@aesculap/shared/format';
import { ONE_SIZE, fitsSize, heightGap, isNearHeight } from '@aesculap/shared/sizes';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { api, isApiError } from '@/lib/api';
import { lastVariant, rememberVariant } from '@/lib/capsule';
import { addToCart } from '@/lib/cart';
import type { ProductDetails } from '@/lib/catalog';
import { DeliveryEstimate } from './DeliveryEstimate';
import { COLOR_EVENT } from './Gallery';
import { FavButton } from './FavButton';
import { RestockNotify } from './RestockNotify';
import { Stars } from './Stars';
import r from './reviews.module.css';
import { SizeChart } from './SizeChart';
import p from './product.module.css';

/** Выбор цвета → размера → ростовки; недоступные сочетания неактивны (ТЗ §4.5). */
export function ProductBuy({ product, viewer = null }: { product: ProductDetails; viewer?: { email: string; hasCapsule: boolean } | null }) {
  const vs = product.variants;
  const colors = useMemo(() => [...new Map(vs.map((v) => [v.color.id, v.color])).values()], [vs]);
  const rec = product.recommended;
  // Стартовый выбор — размер и ростовка из профиля, если они есть в наличии (ТЗ §4.5). У раскупленного — просто свои: их и ждут
  const cm = rec?.heightCm ?? null;
  const exact = (h: string | null) => heightGap(h, cm) === 0;
  const near = (h: string | null) => cm !== null && isNearHeight(heightGap(h, cm), cm);
  const mySize = (v: (typeof vs)[number]) => (v.stock > 0 || product.soldOut) && Boolean(rec?.size) && fitsSize(v.size, rec!.size);
  const firstInStock =
    vs.find((v) => mySize(v) && exact(v.heightRange)) ??
    vs.find((v) => mySize(v) && near(v.heightRange)) ??
    vs.find((v) => v.stock > 0) ??
    vs[0];
  const [colorId, setColorId] = useState(firstInStock.color.id);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(COLOR_EVENT, { detail: colorId }));
  }, [colorId]);
  const ofColor = vs.filter((v) => v.color.id === colorId);
  const sizes = [...new Set(ofColor.map((v) => v.size))];
  const [size, setSize] = useState(firstInStock.size);
  const heights = [...new Set(ofColor.filter((v) => v.size === size).map((v) => v.heightRange).filter((h): h is string => Boolean(h)))];
  const [height, setHeight] = useState<string | null>(firstInStock.heightRange);
  const same = ofColor.filter((v) => v.size === size && (heights.length === 0 || v.heightRange === height));
  // Две вещи с одной подписью («L» и «48» у поставщика): продаём ту, что в наличии
  const variant = same.find((v) => v.stock > 0) ?? same[0];
  const [qty, setQty] = useState(1);
  const [added, setAdded] = useState(false);
  const [capsuleNote, setCapsuleNote] = useState<string | null>(null);
  const [chart, setChart] = useState<'clothes' | 'shoes' | null>(null);

  const pickColor = (id: string) => {
    setColorId(id);
    const own = vs.filter((x) => x.color.id === id);
    // Ничего этого цвета нет — оставляем выбранный размер: на него и подпишутся
    const v = own.find((x) => x.size === size && x.stock > 0) ?? own.find((x) => x.stock > 0) ?? own.find((x) => x.size === size && x.heightRange === height) ?? own.find((x) => x.size === size) ?? own[0];
    setSize(v.size);
    setHeight(v.heightRange);
    setAdded(false);
  };
  const pickSize = (s: string) => {
    setSize(s);
    const own = ofColor.filter((x) => x.size === s);
    const v = own.find((x) => x.heightRange === height && x.stock > 0) ?? own.find((x) => x.stock > 0) ?? own.find((x) => x.heightRange === height) ?? own[0];
    setHeight(v.heightRange);
    setAdded(false);
  };
  const sizeAvailable = (s: string) => ofColor.some((v) => v.size === s && v.stock > 0);
  const isShoes = product.category.slot === 'shoes';
  const price = variant?.price ?? firstInStock.price;
  const oldPrice = variant ? variant.oldPrice : firstInStock.oldPrice;
  const color = colors.find((c) => c.id === colorId)!;
  const chosen = `${size === ONE_SIZE ? 'Единый размер' : size}${height ? ` · ${height}` : ''}`;
  // «Стирка 60°» как в макете — из «до 60° · 600+ циклов» берём температуру
  const washDeg = product.washing?.match(/(\d+)\s*°/)?.[1];
  const ship = product.seller.shipDays <= 1 ? 'отгрузка завтра' : `отгрузка через ${product.seller.shipDays} дн.`;

  return (
    <div className={p.info}>
      <div className={p.meta}>
        {product.brand.name.toUpperCase()}
        {product.externalId && ` · арт. ${product.externalId}`}
      </div>
      <h1 className={p.title}>
        {product.title}, {color.name.toLowerCase()}
      </h1>
      <div className={p.tags}>
        {product.fits && <span className={`${p.tag} ${p.tagFit}`}>Подходит вам</span>}
        {product.treatment && <span className={p.tag}>{product.treatment}</span>}
        {product.washing && <span className={p.tag}>Стирка {washDeg ? `${washDeg}°` : product.washing}</span>}
      </div>
      <div className={r.headRow}>
        {product.reviews && product.reviews.count > 0 && (
          <a href="#reviews" className={r.ratingLink}>
            <Stars value={product.reviews.avg ?? 0} />
            <span>
              {(product.reviews.avg ?? 0).toLocaleString('ru-RU', { minimumFractionDigits: 1 })} · {product.reviews.count} {plural(product.reviews.count, 'отзыв', 'отзыва', 'отзывов')}
            </span>
          </a>
        )}
        <FavButton productId={product.id} title={product.title} variant="page" />
      </div>
      <div className={p.priceRow}>
        <span className={`${p.price} ${product.soldOut ? p.priceOff : ''}`}>{formatRub(price)}</span>
        {product.soldOut && <span className={p.soldOut}>Раскуплено</span>}
        {oldPrice && !product.soldOut && <span className={p.old}>{formatRub(oldPrice)}</span>}
        {product.category.slug === 'kostyumy' && <span className={p.priceNote}>топ + брюки в комплекте</span>}
      </div>
      {product.soldOut && (
        <div className={p.soldOutNote}>
          <p>Сейчас нет ни одного размера и цвета. Выберите свои — напишем на почту, когда они появятся. К новому поступлению цена может измениться.</p>
          {/* Весь раздел тоже может быть раскуплен — тогда похожего предложить нечего */}
          {product.similar ? <Link href={`/catalog/${product.similar.slug}`}>Посмотреть похожие →</Link> : <Link href="/catalog">Посмотреть весь каталог →</Link>}
        </div>
      )}
      {product.promo && !product.soldOut && (
        <div className={p.promo}>
          Акция «{product.promo.badge}» — цена действует до {dateRu(product.promo.endsAt)}
        </div>
      )}

      <div className={p.group}>
        <div className={p.label}>
          {/* Название цвета уже в заголовке товара — в подписи, как в макете, только «Цвет» */}
          <span>Цвет</span>
        </div>
        <div className={p.swatches}>
          {colors.map((c) => (
            <button key={c.id} type="button" className={`${p.swatch} ${c.id === colorId ? p.swatchOn : ''}`} style={{ background: c.hex }} onClick={() => pickColor(c.id)} aria-label={c.name} aria-pressed={c.id === colorId} title={c.name} />
          ))}
        </div>
      </div>

      <div className={p.group}>
        <div className={p.label}>
          <span>Размер</span>
          <button type="button" className={p.chartLink} onClick={() => setChart(isShoes ? 'shoes' : 'clothes')}>
            Таблица размеров
          </button>
        </div>
        <div className={p.sizes}>
          {sizes.map((s) => (
            <button
              key={s}
              type="button"
              className={`${p.size} ${s === size ? p.sizeOn : ''} ${sizeAvailable(s) ? '' : p.sizeOut}`}
              onClick={() => pickSize(s)}
              aria-pressed={s === size}
              aria-label={sizeAvailable(s) ? undefined : `${s} — нет в наличии`}
            >
              {s}
              {rec?.size && s !== ONE_SIZE && fitsSize(s, rec.size) && <small className={p.rec}>Рекомендуем</small>}
            </button>
          ))}
        </div>
      </div>

      {isShoes && rec && !rec.size && (
        <p className={p.shoeHint}>
          Размеры российские. <Link href="/quiz/2">Укажите свой в анкете</Link> — отметим подходящий и подберём обувь в капсулу.
        </p>
      )}

      {heights.length > 0 && (
        <div className={p.group}>
          <div className={p.label}>
            <span>Ростовка</span>
          </div>
          <div className={p.sizes}>
            {heights.map((h) => {
              const ok = ofColor.some((v) => v.size === size && v.heightRange === h && v.stock > 0);
              return (
                <button key={h} type="button" className={`${p.size} ${p.sizeWide} ${h === height ? p.sizeOn : ''} ${ok ? '' : p.sizeOut}`} aria-label={ok ? undefined : `${h} — нет в наличии`} onClick={() => {
                    setHeight(h);
                    setAdded(false);
                  }} aria-pressed={h === height}>
                  {h}
                  {cm !== null && exact(h) && <small className={p.rec}>Рекомендуем</small>}
                  {cm !== null && !heights.some(exact) && near(h) && <small className={p.rec}>Ближайшая</small>}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className={p.stock}>
        {variant && variant.stock > 0
          ? `${chosen} в наличии: ${variant.stock} шт., ${ship}`
          : variant
            ? `${chosen} — нет в наличии. Сообщим, когда появится`
            : 'Этого сочетания нет в наличии — выберите другой размер или цвет'}
        {variant?.supplierSize && <span className={p.supplierSize}>Размер производителя: {variant.supplierSize}</span>}
      </div>

      {variant && variant.stock === 0 ? (
        // Вместо «В корзину» — подписка на поступление выбранного варианта (цвет + размер + ростовка)
        <RestockNotify key={variant.id} variantId={variant.id} productId={product.id} viewer={viewer} rowClass={p.buy} buttonClass={p.toCart} />
      ) : product.soldOut ? null : (
        <div className={p.buy}>
          <div className={p.qty}>
            <button type="button" onClick={() => setQty((q) => Math.max(1, q - 1))} aria-label="Меньше">
              −
            </button>
            <span aria-live="polite">{qty}</span>
            <button type="button" onClick={() => setQty((q) => Math.min(variant?.stock ?? 1, q + 1))} aria-label="Больше">
              +
            </button>
          </div>
          {/* Состояние «в корзине» — компонент button-in-cart (Figma 32:4840): повторное нажатие ведёт в корзину */}
          {added ? (
            <Link href="/cart" className={`${p.toCart} ${p.toCartOn}`} aria-live="polite">
              ✓ Добавлено в корзину
            </Link>
          ) : (
            <button
              type="button"
              className={p.toCart}
              disabled={!variant || variant.stock === 0}
              onClick={() => {
                addToCart(variant!.id, Math.min(qty, variant!.stock), variant!.price);
                setAdded(true);
              }}
            >
              Добавить в корзину
            </button>
          )}
          {/* Кнопка есть, только когда она что-то сделает: у раздела есть место в капсуле, а капсула собрана */}
          {product.category.slot &&
            (viewer?.hasCapsule ? (
              variant && variant.stock > 0 && <ToCapsule key={variant.id} variantId={variant.id} onSay={setCapsuleNote} />
            ) : (
              <Link href="/quiz/1" className={p.toCapsule}>
                Подобрать капсулу
              </Link>
            ))}
        </div>
      )}

      <p className={p.capsuleNote} role="status">
        {capsuleNote}
      </p>

      {/* Заказать раскупленное нельзя — и сроки доставки обещать не с чего */}
      {!product.soldOut && <DeliveryEstimate slug={product.slug} variantId={variant?.id ?? null} sellerCity={product.seller.city} />}

      {chart && <SizeChart chart={product.sizeChart} initial={chart} onClose={() => setChart(null)} />}
    </div>
  );
}

/** «Добавить в капсулу»: вещь встаёт на своё место вместо прежней и закрепляется (в том варианте, который смотрели последним) */
function ToCapsule({ variantId, onSay }: { variantId: string; onSay: (text: string | null) => void }) {
  const [state, setState] = useState<{ busy?: boolean; no?: number }>({});
  // Выбрали другой размер или цвет — прежнее сообщение уже не про него
  useEffect(() => () => onSay(null), [onSay]);
  const add = async () => {
    setState({ busy: true });
    onSay(null);
    try {
      const cap = await api<{ variantNo: number; notice: string | null }>(`/me/capsule/${lastVariant()}/items`, { variantId });
      rememberVariant(cap.variantNo);
      setState({ no: cap.variantNo });
      onSay(cap.notice);
    } catch (e) {
      setState({});
      onSay(isApiError(e) ? e.message : 'Нет связи с сервером — попробуйте ещё раз');
    }
  };
  return state.no ? (
    <Link href={`/capsule?variant=${state.no}`} className={p.toCapsule}>
      ✓ Открыть капсулу
    </Link>
  ) : (
    <button type="button" className={p.toCapsule} onClick={add} disabled={state.busy}>
      {state.busy ? 'Добавляем…' : 'Добавить в капсулу'}
    </button>
  );
}
