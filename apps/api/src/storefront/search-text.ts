import { cut } from '@aesculap/shared';

/**
 * Разбор поисковой строки каталога: нормализация, синонимы, исправление опечаток по словарю витрины.
 * Сам поиск (SQL) — в CatalogService.searchIds; здесь только чистые функции, их удобно тестировать.
 */

/** Неверная раскладка: «rjcnfv» → «костюм» (ТЗ §4.1). */
const EN = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`";
const RU = 'йцукенгшщзхъфывапролджэячсмитьбюё';
export function swapLayout(text: string): string {
  return text
    .toLowerCase()
    .split('')
    .map((c) => {
      const i = EN.indexOf(c);
      if (i >= 0) return RU[i];
      const j = RU.indexOf(c);
      return j >= 0 ? EN[j] : c;
    })
    .join('');
}

/** Нижний регистр, ё → е, одиночные пробелы, не длиннее 100 символов. */
export function normalizeQuery(q: string): string {
  return cut(q.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim(), 100);
}

/**
 * Синонимы: группы равнозначных названий. Запрос с любым членом группы ищет и по остальным
 * (фраза заменяется целиком: «медицинский халат» → «халат»). Правка — здесь, в коде; в админке не нужна.
 */
export const SYNONYMS: string[][] = [
  ['скраб', 'скрабы', 'костюм', 'хирургичка', 'хирургический костюм', 'медицинский костюм', 'медкостюм', 'scrubs', 'scrub'],
  ['халат', 'медицинский халат', 'медхалат', 'врачебный халат', 'лабораторный халат'],
  ['сабо', 'кроксы', 'крокс', 'crocs', 'медицинская обувь', 'обувь медицинская', 'обувь', 'медицинские тапочки', 'тапочки', 'тапки', 'шлепанцы'],
  ['шапочка', 'колпак', 'шапка', 'медицинская шапочка', 'хирургическая шапочка', 'бандана'],
  ['брюки', 'штаны', 'медицинские брюки', 'джоггеры'],
  ['топ', 'блуза', 'блузка', 'туника', 'рубашка', 'медицинская блуза'],
  ['футболка', 'майка', 'медицинская футболка'],
  ['бейдж', 'бэйдж', 'бейджик'],
  ['маска', 'медицинская маска'],
];

/** Слова, которые сами по себе ничего не уточняют: в условии «все слова» не участвуют, если есть другие. */
const STOP = new Set(['медицинский', 'медицинская', 'медицинские', 'медицинское', 'медицинскую', 'мед', 'для', 'и', 'с', 'со', 'в', 'на', 'по', 'из', 'от']);

/** Слова запроса: разделитель — пробел, кавычки и скобки по краям слова отбрасываются (точку и запятую — нет: в другой раскладке это буквы). */
export function words(q: string): string[] {
  return q
    .split(' ')
    .map((w) => w.replace(/^[«»"'()]+|[«»"'()]+$/g, ''))
    .filter(Boolean);
}

/** Значимые слова для условия «все слова»: без стоп-слов (если после них что-то остаётся) и однобуквенных. */
export function significant(ws: string[]): string[] {
  const long = ws.filter((w) => w.length >= 2);
  const meaningful = long.filter((w) => !STOP.has(w));
  return meaningful.length ? meaningful : long;
}

/** Варианты строки по синонимам: каждая найденная фраза группы заменяется на остальных членов группы. */
export function expandSynonyms(q: string, limit = 8): string[] {
  const out = new Set([q]);
  const padded = ` ${q} `;
  for (const group of SYNONYMS) {
    // Сначала длинные фразы: «медицинский халат» раньше «халат»
    const hit = [...group].sort((a, b) => b.length - a.length).find((term) => padded.includes(` ${term} `));
    if (!hit) continue;
    for (const alt of group) {
      if (alt === hit) continue;
      out.add(padded.replace(` ${hit} `, ` ${alt} `).trim());
      if (out.size >= limit) return [...out];
    }
  }
  return [...out];
}

// Строки таблицы расстояний — общие на все вызовы: функция синхронная, а вызывается десятки тысяч раз за запрос
let rows = [new Uint16Array(128), new Uint16Array(128), new Uint16Array(128)];

/**
 * Расстояние Дамерау — Левенштейна (вставка, удаление, замена, перестановка соседних). Точное значение — до max,
 * дальше — max + 1. Считается только полоса шириной max вокруг диагонали: за ней расстояние заведомо больше.
 */
export function editDistance(a: string, b: string, max = 3): number {
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > max) return max + 1;
  if (m + 2 > rows[0].length) rows = rows.map(() => new Uint16Array(m + 64));
  let [prev2, prev, cur] = rows;
  const far = max + 1;
  for (let j = 0; j <= m; j++) prev[j] = Math.min(j, far);
  for (let i = 1; i <= n; i++) {
    const from = Math.max(1, i - max);
    const to = Math.min(m, i + max);
    const ca = a.charCodeAt(i - 1);
    cur[from - 1] = from === 1 ? Math.min(i, far) : far;
    let rowMin = cur[from - 1];
    for (let j = from; j <= to; j++) {
      const cb = b.charCodeAt(j - 1);
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca === cb ? 0 : 1));
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) v = Math.min(v, prev2[j - 2] + 1);
      if (v > far) v = far;
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (to < m) cur[to + 1] = far;
    if (rowMin > max) return far;
    [prev2, prev, cur] = [prev, cur, prev2];
  }
  return prev[m];
}

/**
 * Сколько опечаток допускаем в слове: 3 буквы — одна замена или перестановка (длина та же),
 * 4–6 — одна, от 7 — две. Триграммы pg_trgm на коротких словах почти не работают — для них это главный путь.
 */
export function typoBudget(len: number): number {
  if (len < 3) return 0;
  if (len < 7) return 1;
  return 2;
}

/**
 * Исправления слова по словарю витрины (слова из названий товаров, брендов и категорий).
 * Слово, которое и так встречается в словаре (целиком или как часть), не исправляется.
 * Сравнение — со словом словаря целиком и с его началом той же длины (недописанное слово с опечаткой: «кастю» → «костюм»).
 */
export function corrections(word: string, vocab: string[], budget = typoBudget(word.length), take = 3): string[] {
  if (budget === 0 || /\d/.test(word)) return [];
  if (vocab.some((v) => v.includes(word))) return [];
  const scored: { w: string; d: number }[] = [];
  for (const v of vocab) {
    if (word.length === 3 && v.length !== 3) continue;
    let d = editDistance(word, v, budget);
    if (word.length >= 4 && v.length > word.length) d = Math.min(d, editDistance(word, v.slice(0, word.length), budget));
    if (d <= budget) scored.push({ w: v, d });
  }
  return scored
    .sort((a, b) => a.d - b.d || a.w.length - b.w.length || a.w.localeCompare(b.w))
    .slice(0, take)
    .map((x) => x.w);
}

/** Слова для словаря: буквенно-цифровые части текста длиной от 3 символов. */
export function vocabWords(text: string): string[] {
  return normalizeQuery(text)
    .split(/[^a-zа-я0-9]+/)
    .filter((w) => w.length >= 3);
}

/** Похоже на ПДн (email, телефон, длинный номер) — такой запрос в журнал пустых запросов не пишется. */
export function looksPersonal(q: string): boolean {
  return /@/.test(q) || (q.match(/\d/g)?.length ?? 0) >= 7;
}
