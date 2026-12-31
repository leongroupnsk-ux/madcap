/** Вариант капсулы, который покупатель смотрел последним: его открываем снова и в него ставим вещь со страницы товара */
const KEY = 'capsule-variant';

export function rememberVariant(no: number) {
  try {
    localStorage.setItem(KEY, String(no));
  } catch {
    /* приватный режим */
  }
}

export function lastVariant(): number {
  try {
    const n = Number(localStorage.getItem(KEY));
    return n >= 1 && n <= 3 ? n : 1;
  } catch {
    return 1;
  }
}
