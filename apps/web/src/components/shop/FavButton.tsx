'use client';

import { useEffect, useState } from 'react';
import { onFavoritesChange, readFavorites, toggleFavorite } from '@/lib/favorites';
import { HeartIcon } from '../icons';
import r from './reviews.module.css';

/** Сердечко «В избранное»: на карточке — круглая кнопка поверх фото, на странице товара — рядом с заголовком */
export function FavButton({ productId, title, variant = 'card' }: { productId: string; title: string; variant?: 'card' | 'page' }) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const sync = () => setOn(readFavorites().includes(productId));
    sync();
    return onFavoritesChange(sync);
  }, [productId]);
  return (
    <button
      type="button"
      className={`${variant === 'card' ? r.favCard : r.favPage} ${on ? r.favOn : ''}`}
      aria-pressed={on}
      aria-label={on ? `Убрать «${title}» из избранного` : `Добавить «${title}» в избранное`}
      title={on ? 'В избранном' : 'В избранное'}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setOn(!on);
        void toggleFavorite(productId).then(setOn);
      }}
    >
      <HeartIcon full={on} />
      {variant === 'page' && <span>{on ? 'В избранном' : 'В избранное'}</span>}
    </button>
  );
}
