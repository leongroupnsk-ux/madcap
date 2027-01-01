type Art = 'cart' | 'favorites' | 'capsule' | 'search' | 'not-found' | 'error' | 'order-success' | 'quiz' | 'orders';

/** Рисунок пустого экрана. Он ничего не сообщает сам — смысл в тексте рядом, поэтому скрыт от скринридеров */
export function EmptyArt({ name, size = 160, centered }: { name: Art; size?: number; centered?: boolean }) {
  return <img src={`/design/empty/${name}.svg`} alt="" width={size} height={size} decoding="async" style={{ display: 'block', flex: 'none', maxWidth: '100%', margin: centered ? '0 auto 20px' : undefined }} />;
}
