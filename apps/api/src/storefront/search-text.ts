import { ONE_SIZE, cut, normalizeSize, sizeLabels, sizesOf } from '@aesculap/shared';

/**
 * Разбор поисковой строки каталога: нормализация, синонимы, исправление опечаток по словарю витрины.
 * План и сам запрос (SQL) — в search-plan.ts; здесь только чистые функции, их удобно тестировать.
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
 * Синонимы: группы равнозначных названий. Запрос с любым членом группы ищет и по остальным (фраза заменяется целиком,
 * в любом порядке и форме: «халаты медицинские» → «халат»). Правка — здесь, в коде; в админке не нужна.
 */
export const SYNONYMS: string[][] = [
  ['скраб', 'скрабы', 'костюм', 'хирургичка', 'хирургический костюм', 'медицинский костюм', 'медкостюм', 'scrubs', 'scrub'],
  ['халат', 'медицинский халат', 'медхалат', 'врачебный халат', 'лабораторный халат'],
  ['сабо', 'кроксы', 'крокс', 'crocs', 'медицинская обувь', 'обувь', 'медицинские тапочки', 'тапочки', 'тапки', 'шлепанцы'],
  ['шапочка', 'колпак', 'шапка', 'медицинская шапочка', 'хирургическая шапочка', 'бандана'],
  ['брюки', 'штаны', 'медицинские брюки', 'джоггеры'],
  ['топ', 'блуза', 'блузка', 'туника', 'рубашка', 'медицинская блуза'],
  ['футболка', 'майка', 'медицинская футболка'],
  ['бейдж', 'бэйдж', 'бейджик'],
  ['маска', 'медицинская маска'],
  ['жилет', 'жилетка'],
];

/** Слова, которые сами по себе ничего не уточняют: в условии «все слова» не участвуют, если есть другие. */
const STOP = new Set([
  'медицинский', 'медицинская', 'медицинские', 'медицинское', 'медицинскую', 'мед', 'для', 'и', 'с', 'со', 'в', 'на', 'по', 'из', 'от',
  // «Халат врача», «костюм для клиники» — это любой халат и костюм; «белого цвета» — то же, что «белый»
  'врач', 'врача', 'врачу', 'врачи', 'врачей', 'врачам', 'клиника', 'клиники', 'цвет', 'цвета',
  // «Халат размер 48» — то же, что «халат 48»
  'размер', 'размера', 'р.', 'р-р',
]);

/** Окончания, по которым отличаются формы одного слова, и последняя гласная: «шапочки» — «шапочк», «белья» — «бель» */
const INFLECTION = '(?:[ыиая]ми|[ое]го|[ое]му|[ыиое]й|ая|яя|ое|ее|[ыи]е|[ыи]х|ую|юю|[ыиоеая]м|[ая]х|[ое]в)';
const TAIL = '[аеиоуыэюяьй]';
const LONG_TAIL = new RegExp(`${INFLECTION}$`);
const SHORT_TAIL = new RegExp(`${TAIL}$`);
const CONSONANT = '[бвгджзклмнпрстфхцчшщ]';
const FLEETING = new RegExp(`^(..+${CONSONANT})[ое]к$`);
/**
 * Основа слова — короче четырёх букв только у слова из четырёх: «бельё» не должно совпасть с «белым». Беглая гласная в неё
 * не входит: «хлопок» — «хлопка», «рисунок» — «рисунки». Сравниваем основы только у верно написанных слов: опечатку ищет corrections.
 */
export function stem(w: string): string {
  if (!/^[а-я]{4,}$/.test(w)) return w;
  const long = w.replace(LONG_TAIL, '');
  return (long !== w && long.length >= 4 ? long : w.replace(SHORT_TAIL, '')).replace(FLEETING, '$1к');
}
/** Начало слова — для поиска в названии: беглая гласная в нём может и быть */
export const anyVowel = (base: string) => escapeRe(base).replace(new RegExp(`(${CONSONANT})к$`), '$1[ое]?к');
const ENDING = `(?:${INFLECTION}|${TAIL})?(?![a-zа-я0-9])`;
/** Основа с любым окончанием, целым словом */
export const anyForm = (base: string) => anyVowel(base) + ENDING;

/** Начало синонима: слово ещё набирают, исправлять его рано */
export const isBegun = (w: string) => w.length >= 4 && SYNONYMS.some((group) => group.some((term) => term.startsWith(w)));
/** Слово — этот синоним: в любой форме или без последних двух букв. Короче нельзя: «хирург» — это ещё не «хирургичка» */
const isTerm = (w: string, term: string) => stem(term) === stem(w) || (w.length >= 4 && term.startsWith(w) && term.length - w.length <= 2);
/** Слово из словаря синонимов или то, что ничего не уточняет: опечаток в нём нет */
export const isCommon = (w: string) => STOP.has(w) || SYNONYMS.some((group) => group.some((term) => isTerm(w, term)));
/** Однокоренные синонимы: «блузка» — «блуза», «шапка» — «шапочка». В названии такое слово — не хуже набранного */
export const kindred = (w: string) => SYNONYMS.filter((group) => group.some((term) => isTerm(w, term))).flat().filter((term) => term !== w && term.slice(0, 3) === w.slice(0, 3) && !term.includes(' '));

/** Пол, о котором говорит слово, и как о нём пишут в названиях: «женский», «для женщин», «жен.», но не «Женева» */
export const GENDERS = { female: 'жен(?:ск|щин|(?![а-я]))', male: 'муж(?:ск|чин|(?![а-я]))' };
export type Gender = keyof typeof GENDERS;
export const genderOf = (w: string): Gender | null => (/^жен(?:ск|щ|с?\.?$)/.test(w) ? 'female' : /^муж(?:ск|ч|с?\.?$)/.test(w) ? 'male' : null);

/** «Из чего сделано»: «флис-овый», «замш-евый», «кож-аный», «льн-яной» */
const MADE_OF = '(?:[ое]в|[ая]н)';
const ADJECTIVE = '(?:[ыио]й|[ая]я|[ое]е|[ыи]е|[ое]го|[ое]му|[ыи]ми?|[ыи]х|[ую]ю)$';
const MATERIAL = new RegExp(MADE_OF + ADJECTIVE);
const RELATED = new RegExp(`(?:ическ|ческ|инск|ск|аторн|ированн|н)${ADJECTIVE}`);
/**
 * Чем однокоренные слова похожи в названии: «хлопковый» — «из хлопка», «из кожи» — «кожаный», «хирургический» — «хирург», «женский» —
 * «для женщин». Просто общее начало — ещё не корень: «кардиолог» — не «кардиган», «ПрофиМед» — не «Профи». Поэтому отбрасываем только
 * суффикс, а короткий корень (до пяти букв) ищем целым словом: само по себе такое начало есть у чего угодно. null — искать нечего
 */
export function rootOf(w: string): string | null {
  const gender = genderOf(w);
  if (gender) return GENDERS[gender];
  if (!/^[а-я]{4,}$/.test(w) || isCommon(w)) return null;
  const base = stem(w);
  const strip = (from: string, suffix: RegExp, min: number) => [from.replace(suffix, '')].filter((x) => x !== from && x.length >= min);
  const [root = base] = [...strip(w, MATERIAL, 3), ...strip(w, RELATED, 5), ...strip(base, /(?:аци|ик?)$/, 5)];
  if (root.length < 5) return root === w ? null : `${anyVowel(root)}${MADE_OF}?${ENDING}`;
  return root === base ? null : anyVowel(root);
}

/** Как слово звучит: безударные гласные («ци» и «цы» — тоже) и парные согласные не различаются, двойные буквы — одна */
const ALIKE: Record<string, string> = { о: 'а', е: 'и', э: 'и', ы: 'и', б: 'п', в: 'ф', г: 'к', д: 'т', ж: 'ш', з: 'с' };
const sound = (w: string) => stem(w).replace(/./g, (c) => ALIKE[c] ?? c).replace(/(.)\1/g, '$1');
/** Звучит как одно из этих слов, а написано иначе: «кастюм», «медецинский». Другая форма того же слова — не ошибка */
function misspelled(right: string[]) {
  const sounds = new Set(right.map(sound));
  const bases = new Set(right.map(stem));
  return (w: string) => w.length >= 5 && sounds.has(sound(w)) && !bases.has(stem(w));
}
const isWrongStop = misspelled([...STOP]);
/**
 * «Кастюм», «медецинский» и «херург» в названии товара — ошибка, а не новое слово: в словаре витрины ей не место, иначе в запросе
 * её не исправить. Верные слова — синонимы, те, что ничего не уточняют, и специальности
 */
export const misprints = (specialties: Named[]) => misspelled([...SYNONYMS.flat(), ...STOP, ...specialties.map((s) => s.name)].flatMap(vocabWords));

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
  // «Медецинский костюм» — тоже любой костюм
  const meaningful = long.filter((w) => !STOP.has(w) && !isWrongStop(w));
  return meaningful.length ? meaningful : long;
}

/** Варианты строки по синонимам: каждая найденная фраза группы заменяется на остальных членов группы. */
export function expandSynonyms(q: string, limit = 8): string[] {
  const out = new Set([q]);
  const ws = q.split(' ');
  for (const group of SYNONYMS) {
    // Сначала длинные фразы: «медицинский халат» раньше «халат». at — где в запросе стоят слова фразы
    const at = [...group].sort((a, b) => b.length - a.length).map((term) => term.split(' ').map((x) => ws.findIndex((w) => isTerm(w, x)))).find((list) => !list.includes(-1));
    if (!at) continue;
    const first = Math.min(...at);
    for (const alt of group) {
      out.add(ws.flatMap((w, i) => (i === first ? [alt] : at.includes(i) ? [] : [w])).join(' '));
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

// ─── Цвета и специальности ──────────────────────────────────────────────

export type Named = { id: string; name: string };

const HARD = ['ый', 'ой', 'ая', 'ое', 'ые', 'ого', 'ому', 'ым', 'ом', 'ых', 'ую', 'ыми'];
const SOFT = ['ий', 'яя', 'ее', 'ие', 'его', 'ему', 'им', 'ем', 'их', 'юю', 'ей', 'ими'];
/** Окончание слова из справочника → окончания остальных форм */
const ENDINGS: [RegExp, string[]][] = [
  [/(ый|ой)$/, HARD],
  [/(ий|ая)$/, [...HARD, ...SOFT]],
  [/а$/, ['ы', 'и', 'е', 'у', 'ой', 'ам', 'ами', 'ах']],
  [/я$/, ['и', 'е', 'ю', 'ей', 'ям', 'ями', 'ях']],
  [/[йь]$/, ['я', 'ю', 'ем', 'е', 'и', 'ей', 'ям', 'ями', 'ях']],
  [/(?<=[бвгджзклмнпрстфхцчшщ])$/, ['а', 'у', 'ом', 'ем', 'е', 'ы', 'и', 'ов', 'ей', 'ам', 'ами', 'ах']],
];

/**
 * Формы слова по его словарному виду: «белый» → «белая», «белого»… Именно формы, а не отрезанная основа:
 * по основам «бельё» совпало бы с «белым», а «серия» — с «серым».
 */
export function wordForms(name: string): string[] {
  const word = normalizeQuery(name);
  const [re, endings] = ENDINGS.find(([x]) => x.test(word)) ?? [/$/, []];
  const stem = word.replace(re, '');
  return [...new Set([word, ...endings.map((e) => stem + e), ...(word.endsWith('стра') ? [word.replace(/тра$/, 'тер')] : [])])];
}

/**
 * Как ещё покупатели называют цвет (also) и какие оттенки показать вместе с ним, но после него (shades).
 * Ключ — название цвета из справочника. Цвет, которого здесь нет, ищется по своему названию.
 * Слова из also понимает и импорт поставщика (import/match.ts) — там они должны вести к тому же цвету.
 */
export const COLOR_WORDS: Record<string, { also?: string[]; shades?: string[] }> = {
  Белый: { also: ['белоснежный'] },
  Молочный: { also: ['айвори', 'сливочный', 'кремовый'] },
  Бежевый: { also: ['беж', 'песочный'] },
  Серый: { shades: ['Графит'] },
  Графит: { also: ['графитовый', 'тёмно-серый', 'антрацит', 'антрацитовый'] },
  Синий: { shades: ['Тёмно-синий', 'Васильковый'] },
  'Тёмно-синий': { also: ['индиго', 'navy'] },
  Голубой: { also: ['небесный'] },
  Васильковый: { also: ['ультрамариновый'] },
  Бирюзовый: { also: ['бирюза'] },
  Мятный: { also: ['мята', 'ментоловый', 'фисташковый'] },
  Зелёный: { also: ['салатовый'], shades: ['Изумрудный', 'Оливковый', 'Шалфей', 'Мятный'] },
  Изумрудный: { also: ['изумруд', 'тёмно-зелёный'] },
  Шалфей: { also: ['шалфейный', 'шалфеевый'] },
  Оливковый: { also: ['олива', 'хаки'] },
  Красный: { shades: ['Бордовый', 'Терракота'] },
  Бордовый: { also: ['бордо', 'вишнёвый', 'винный', 'марсала'] },
  Терракота: { also: ['терракотовый', 'кирпичный'] },
  Розовый: { also: ['пудровый', 'фуксия'] },
  Персиковый: { also: ['персик', 'абрикосовый'] },
  Фиолетовый: { shades: ['Лаванда'] },
  Лаванда: { also: ['лавандовый', 'сиреневый', 'лиловый'] },
  Коричневый: { also: ['шоколадный', 'кофейный'] },
  Оранжевый: { also: ['коралловый'], shades: ['Терракота'] },
  Жёлтый: { also: ['лимонный', 'горчичный'] },
};

/**
 * Цвет, который назвал покупатель: exact — он сам, near — близкие оттенки (id из справочника), text — как он пишется в названии товара,
 * name — как пишется имя модели: «Графит», «Мята» с большой буквы. Прилагательные так не отличить: «Костюм Белый» — это цвет
 */
export type ColorHit = { exact: string[]; near: string[]; text: string; name: string | null };

const SHADE = '(?:темно|светло|ярко|нежно|бледно)';
const compact = (s: string) => s.replace(/[-\s]/g, '');
/** Слово внутри регулярного выражения: все знаки — буквально */
export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** «тёмно-синий», «тёмно синий» и «темносиний» — одно слово */
const anyHyphen = (s: string) => escapeRe(s).replace(/-/g, '[- ]?');
const whole = (forms: string[]) => `(?:${forms.map(anyHyphen).join('|')})(?![a-zа-я0-9])`;
/** Слово — одна из форм name; недописанное (от 4 букв, «сини») — её начало: подсказки идут по мере набора */
const isForm = (word: string, name: string) => wordForms(name).some((f) => compact(f) === compact(word));
const isStart = (word: string, name: string) => word.length >= 4 && wordForms(name).some((f) => compact(f).startsWith(compact(word)));

/** Какие цвета справочника назвали этим словом; null — слово не про цвет */
export function colorsOf(word: string, colors: Named[]): ColorHit | null {
  const names = [...new Set([...Object.keys(COLOR_WORDS), ...colors.map((c) => c.name)])];
  const also = (name: string) => COLOR_WORDS[name]?.also ?? [];
  // Своё название цвета важнее прозвища: появится в справочнике «Сиреневый» — слово поведёт к нему, а не к «Лаванде»
  const own = names.filter((n) => isForm(word, n));
  const nick = own.length ? [] : names.filter((n) => also(n).some((a) => isForm(word, a)));
  const begun = own.length || nick.length ? [] : names.filter((n) => [n, ...also(n)].some((a) => isStart(word, a)));
  const meant = [...own, ...nick, ...begun];
  // «Синий» — это и часть «Тёмно-синего», «роза» — «Пыльной розы»
  const part = names.filter((n) => /[-\s]/.test(n)).flatMap((n) => n.split(/[-\s]+/).filter((x) => isForm(word, x)).map((x) => ({ n, x })));
  const shades = [...meant.flatMap((n) => COLOR_WORDS[n]?.shades ?? []), ...part.map((p) => p.n)];
  const ids = (list: string[]) => colors.filter((c) => list.includes(c.name)).map((c) => c.id);
  if (meant.length || part.length) {
    const exact = ids(meant);
    const said = [...own, ...nick.flatMap((n) => also(n).filter((a) => isForm(word, a))), ...part.map((p) => p.x)];
    const nouns = [...new Set(said.map(normalizeQuery))].filter((n) => !/([ыио]й|ая)$/.test(n)).map((n) => escapeRe(n[0].toUpperCase() + n.slice(1)));
    return {
      exact,
      near: ids(shades).filter((id) => !exact.includes(id)),
      text: said.length ? whole([...new Set(said.flatMap(wordForms))]) : anyHyphen(word),
      name: nouns.length ? `(?:${nouns.join('|')})(?![A-Za-zА-Яа-я0-9])` : null,
    };
  }
  // «Светло-зелёный», «ярко-красный»: такого цвета в справочнике нет — показываем зелёные и красные
  const base = new RegExp(`^${SHADE}-?([а-я]{3,})$`).exec(word);
  const hit = base && colorsOf(base[1], colors);
  return hit ? { exact: [], near: [...hit.exact, ...hit.near], text: anyHyphen(word), name: null } : null;
}

/** «темно синий» и «темносиний» → «темно-синий»: дальше это одно слово запроса */
export function joinShades(q: string, colors: Named[]): string {
  return q.replace(new RegExp(`(^| )(${SHADE}) ?-? ?([а-я]{3,})(?= |$)`, 'g'), (all, before: string, shade: string, color: string) => (colorsOf(color, colors) ? `${before}${shade}-${color}` : all));
}

/**
 * Название цвета, в котором ошиблись одной буквой: «белй», «чорные». Двух ошибок не прощаем — «красивый» стал бы «красным».
 * У коротких слов (белый, серый, синий) сравниваем только с самим названием: от «белые» до «белье» тоже одна буква.
 */
export function colorFixes(word: string, colors: Named[]): string[] {
  if (typoBudget(word.length) === 0 || word.length < 4 || /\d/.test(word)) return [];
  const names = [...Object.entries(COLOR_WORDS).flatMap(([n, x]) => [n, ...(x.also ?? [])]), ...colors.map((c) => c.name)].map(normalizeQuery).filter((n) => n.length >= 5);
  const forms = new Set(names.flatMap((n) => (n.length >= 6 ? wordForms(n) : [n])));
  return [...forms].filter((f) => editDistance(word, f, 1) === 1).slice(0, 3);
}

/**
 * Специальности, о которых говорит слово: «хирурга», «стоматологов», «медсестра» (операционная, детская, старшая — тоже).
 * Прилагательное само по себе ничего не значит: «детский халат» — не для детской медсестры. Поэтому ему нужно ещё слово
 * из той же специальности; all — все слова запроса.
 */
export function specialtiesOf(word: string, all: string[], specialties: Named[]): string[] {
  const is = (w: string, part: string) => isForm(w, part) || isStart(w, part);
  return specialties
    .filter((s) => {
      const parts = vocabWords(s.name);
      return parts.some((p) => is(word, p) && (!/(ый|ая|[^щ]ий)$/.test(p) || all.some((w) => parts.some((x) => x !== p && is(w, x)))));
    })
    .map((s) => s.id);
}

/**
 * Размеры вещи, которой подойдёт «48», «XL», «хл», «48-50» или «38»: число — и размер одежды, и размер обуви, у самих вещей
 * они записаны по-разному и не путаются. «С» кириллицей — предлог, а не размер. Пусто — слово не про размер.
 */
export function sizesOfWord(w: string): string[] {
  if (!/^(?:\d{2}(?:[-–]\d{2})?|[2-8]?[xх]{0,3}[smlмл]|[2-8]?[xх]{1,3}с|[2-8][xх])$/.test(w)) return [];
  const sizes = [normalizeSize(w), normalizeSize(w, { shoes: true })].flatMap((x) => (x && x.size !== ONE_SIZE ? sizesOf(x.size) : []));
  return [...new Set(sizes.flatMap((s) => sizeLabels(s)))];
}

/**
 * Артикул так, как он написан на странице товара («арт. MT-1101», «арт. КСТ 101», «№ 1101»), — без приставки. Дальше должно
 * идти то, что на него похоже. После «арт» без точки русские буквы — не длиннее двух: «арт деко 48» — это название
 */
export const articleText = (q: string) =>
  q.replace(/(^| )(?:(?:арт[.:]+ ?|артикул(?:[.:]+ ?| ))(?:[№#] ?)?(?=\S*\d|[a-z]+[-_/]|[a-zа-я]{1,4} \S*\d)|(?:арт (?:[№#] ?)?|[№#] ?)(?=\S*\d|[a-z]+[-_/]|(?:[a-z]{1,4}|[а-я]{1,2}) \S*\d))/g, '$1');

/**
 * Артикул без разделителей: «MT-1101», «mt 1101» и «MT_1101» — один и тот же. Слово без цифр — артикул,
 * только если оно латиницей и через дефис («UNI-TOP-M»); null — это не артикул.
 */
export function articleKey(raw: string): string | null {
  // Знаки по краям — от текста вокруг: «№1101», «MT-1101,»
  const text = raw.replace(/^[№#]+|[,:;]+$/g, '');
  const key = text.replace(/[-_/.\s]/g, '');
  return key.length >= 3 && (/\d/.test(key) || /^[a-z]+([-_/][a-z]+)+$/.test(text)) ? key : null;
}

/** Похоже на ПДн (email, телефон, длинный номер) — такой запрос в журнал пустых запросов не пишется. */
export function looksPersonal(q: string): boolean {
  return /@/.test(q) || (q.match(/\d/g)?.length ?? 0) >= 7;
}
