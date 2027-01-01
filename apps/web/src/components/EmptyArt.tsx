type Art = 'cart' | 'favorites' | 'capsule' | 'search' | 'not-found' | 'error' | 'order-success' | 'quiz' | 'orders';

/** Рисунок пустого экрана. Он ничего не сообщает сам — смысл в тексте рядом, поэтому скрыт от скринридеров */
export function EmptyArt({ name, size = 160, className }: { name: Art; size?: number; className?: string }) {
  return <img src={`/design/empty/${name}.svg`} alt="" width={size} height={size} decoding="async" className={className} style={{ display: 'block', flex: 'none', maxWidth: '100%' }} />;
}
