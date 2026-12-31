// Без zod, как format.ts: размеры нужны странице товара, а схемы и zod ей в браузере не нужны (docs/PERF.md)

export const SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL'] as const;
/** Российские размеры обуви: европейский обычно на 1 больше */
export const SHOE_SIZES = ['35', '36', '37', '38', '39', '40', '41', '42', '43', '44', '45', '46'] as const;
export const HEIGHT_RANGES = ['158–164', '164–170', '170–176', '176–182', '182–188'] as const;

/**
 * Размеры и ростовки по справочнику. Поставщики пишут их как угодно: «48», «48-50/170-176», «2XL», «рост 170»,
 * «96-100» (обхват груди). На витрине, в фильтрах и в подборе размер один — как в анкете покупателя: XS…XXXL.
 * Двойной размер остаётся двойным («L–XL») и подходит покупателям обоих.
 */

/** Шкала шире анкеты: такие размеры продаются, но покупателю с размером из анкеты не подходят */
const SCALE: readonly string[] = ['XXS', ...SIZES, '4XL', '5XL', '6XL', '7XL', '8XL'];
const L = SCALE.indexOf('L');
/** Российский размер первого деления шкалы; дальше шаг 2 — как в таблице размеров на сайте (48 = L) */
const RU_FIRST = 40;
/** Показывается покупателю как есть: «Размер единый», «Графит · единый» */
export const ONE_SIZE = 'единый';

export type SizeTable = { columns: string[]; rows: string[][] };
export type SizeOptions = {
  /** Обувь: числа — размер стопы, а не российский размер одежды */
  shoes?: boolean;
  /** Колпаки, носки, ремни: числа — обхват или длина, к размеру одежды не приводятся */
  accessory?: boolean;
  /** Детские вещи: число — рост ребёнка («104», «110-116»), к взрослой шкале не приводится */
  kids?: boolean;
  /** Таблица размеров бренда: у него 48 может быть M */
  chart?: SizeTable | null;
};

const label = (list: readonly string[], lo: number, hi: number) => (lo === hi ? list[lo] : `${list[lo]}–${list[hi]}`);

/** Буквенный размер, в том числе набранный кириллицей и вида 2XL; −1 — не размер */
function letterIndex(token: string): number {
  const t = token.replace(/Х/g, 'X').replace(/М/g, 'M').replace(/С/g, 'S').replace(/Л/g, 'L');
  if (t === 'M') return L - 1;
  const m = /^(?:(\d{1,2})X|(X*))([SL])$/.exec(t) ?? /^(\d{1,2})X()()$/.exec(t);
  if (!m) return -1;
  const n = m[1] ? Number(m[1]) : m[2].length;
  const i = m[3] === 'S' ? L - 2 - n : L + n;
  return i >= 0 && i < SCALE.length ? i : -1;
}

/** Российский размер → деления шкалы: сначала по таблице бренда, иначе по общей */
function ruIndex(n: number, chart?: SizeTable | null): number[] {
  if (chart) {
    const ru = chart.columns.findIndex((c) => /росс|^ru/i.test(c));
    const int = chart.columns.findIndex((c) => /межд|^int/i.test(c));
    if (ru >= 0 && int >= 0) {
      for (const row of chart.rows) {
        const nums = (row[ru]?.match(/\d+/g) ?? []).map(Number);
        const hit = nums.length === 2 ? n >= nums[0] && n <= nums[1] : nums.includes(n);
        const found = hit ? (row[int] ?? '').toUpperCase().split(/[^0-9A-ZА-Я]+/).map(letterIndex).filter((i) => i >= 0) : [];
        if (found.length) return found;
      }
    }
  }
  const i = (n - RU_FIRST) / 2;
  return Number.isInteger(i) && i >= 0 && i < SCALE.length ? [i] : [];
}

/** Длиннее размер не бывает, а выражения ниже на мегабайте текста считались бы минутами */
const MAX_TEXT = 100;
const clean = (raw: string) =>
  raw
    .slice(0, MAX_TEXT)
    .normalize('NFKC')
    .toUpperCase()
    .replace(/Ё/g, 'Е')
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

const ONE_WORDS = /^(ONE ?SIZE|ONE|OS|O\/S|UNI|UNIVERSAL|FREE ?SIZE|FREE|УНИ|УНИВЕРСАЛЬНЫЙ|УНИВЕРСАЛ|ЕДИНЫЙ|ОДИН РАЗМЕР|БЕЗ РАЗМЕРА|Б\/Р|СТАНДАРТ|СТАНДАРТНЫЙ|НЕТ|-)$/;
// Проверок назад «(?<…)» здесь нет намеренно: Safari до 16.4 не открыл бы с ними страницу товара
const HEIGHT_CM = '(?:1[4-9]\\d|20\\d|21[0-5])';
const HEIGHT_IN_SIZE = new RegExp(`(^|[^\\dА-Я])((?:РОСТ[А-Я]{0,10}[.:]?\\s*)?${HEIGHT_CM}(?:\\s*[-/]\\s*${HEIGHT_CM})?)(?!\\d)\\s*(?:СМ)?`);
const GOST_IN_SIZE = /(^|[^А-Я])(РОСТ[А-Я]{0,10}[.:]?\s*[1-6](?:\s*[-/]\s*[1-6])?)(?!\d)/;
/** Номера роста рядом с размером: «48-50/3-4», «L (5-6)». Одна цифра («M/5») может значить что угодно */
const GOST_PAIR = /([0-9A-ZА-Я)]\s*[\s/,(]\s*)(1\s*-\s*2|3\s*-\s*4|5\s*-\s*6)(?![\d/-]|\s*X)/;
/** «164-96-104» — рост, грудь и бёдра (или талия): размер — только по груди */
const THREE_MARKS = new RegExp(`^(${HEIGHT_CM})\\s*([-/])\\s*(\\d{2,3})\\s*\\2\\s*(\\d{2,3})$`);

const SHOE_LABEL = 'RUS?|РОС[А-Я]{0,10}|EUR?|ЕВР[А-Я]{0,10}|USA?|UK';
const SHOE = new RegExp(`(?:(${SHOE_LABEL})[.:]?\\s*)?(\\d+(?:[.,]\\d+)?)(?:\\s*[-/]\\s*(\\d+(?:[.,]\\d+)?))?(?:\\s*(${SHOE_LABEL})(?![A-ZА-Я])(?!\\s*\\d))?`, 'g');

/** Обувь: российский размер; европейский на единицу больше. Длину стопы и американские размеры сопоставит поставщик */
function shoeSize(s: string): string | null {
  const text = s.replace(/\([^)]*СМ[^)]*\)/g, ' ');
  if (/\d\s*СМ/.test(text)) return null;
  const marks = [...text.matchAll(SHOE)].map((m) => ({ by: (m[1] ?? m[4] ?? '')[0] ?? '', nums: [m[2], m[3]].filter(Boolean).map((n) => Number(n.replace(',', '.'))) }));
  const of = (...by: string[]) => marks.filter((m) => by.includes(m.by));
  // «38 (EU 39)» — одна пара, а не две: верим российскому числу
  const ru = of('R', 'Р').length ? of('R', 'Р') : of('');
  const list = ru.length ? ru : of('E', 'Е').map((m) => ({ ...m, nums: m.nums.map((n) => n - 1) }));
  if (list.length !== 1) return null;
  const [a, b = a] = list[0].nums;
  if ([a, b].some((n) => n < 34 || n > 52 || (n * 2) % 1)) return null;
  const show = (n: number) => String(n).replace('.', ',');
  return a === b ? show(a) : b > a && b - a <= 2 ? `${show(a)}–${show(b)}` : null;
}

/** Обхват груди вместо размера («96-100» в спецодежде): размер — его половина */
const isChest = (n: number) => n >= 84 && n <= 128 && n % 4 === 0;

/** Числа одежды → деления шкалы; null — это не размеры или понять их однозначно нельзя */
function numbersToScale(nums: number[], opts: SizeOptions): number[] | null {
  const chest = nums.filter((n) => n >= 80);
  if (chest.length) {
    // «96-104» — может быть и двойной размер, и грудь с бёдрами
    if (chest.length !== nums.length || !nums.every(isChest) || nums.length > 2 || (nums.length === 2 && nums[1] - nums[0] !== 4)) return null;
    nums = nums.map((n) => n / 2);
  }
  const found = nums.map((n) => ruIndex(n, opts.chart));
  return found.some((f) => !f.length) ? null : found.flat();
}

/**
 * Размер по справочнику и ростовка, если она написана вместе с ним («48/170-176»).
 * null — такого размера не знаем или понять его можно по-разному: его сопоставит поставщик.
 */
export function normalizeSize(raw: string, opts: SizeOptions = {}): { size: string; height: string | null } | null {
  let s = clean(raw);
  if (!s) return null;
  if (opts.shoes) {
    const size = ONE_WORDS.test(s) ? ONE_SIZE : shoeSize(s);
    return size ? { size, height: null } : null;
  }
  // Детский размер — рост от 62 см; «48» у «детского» халата значит, что сам он взрослый
  if (opts.accessory || (opts.kids && Number(/\d+/.exec(s)?.[0] ?? 0) >= 62)) {
    const m = /^(?:РАЗМЕР[А-Я]{0,10}|Р-Р)?[\s.:]*(\d{1,3})(?:\s*[-/]\s*(\d{1,3}))?\s*(?:СМ)?\.?$/.exec(s);
    if (m) return m[2] && Number(m[2]) > Number(m[1]) ? { size: `${m[1]}–${m[2]}`, height: null } : m[2] ? null : { size: m[1], height: null };
  }
  // «2-3XL» — это 2XL и 3XL
  s = s.replace(/(^|\D)([1-9])\s*[-/]\s*([1-9])\s*([XХ][LSЛС]?)(?![A-ZА-Я])/, '$1$2$4-$3$4');
  const marks = THREE_MARKS.exec(s);
  if (marks && isChest(Number(marks[3])) && Number(marks[4]) < 140) s = `${marks[3]} РОСТ ${marks[1]}`;
  let height: string | null = null;
  const h = HEIGHT_IN_SIZE.exec(s) ?? GOST_IN_SIZE.exec(s) ?? GOST_PAIR.exec(s);
  if (h) {
    height = normalizeHeight(h[2]) ?? null;
    s = s.replace(h[0], `${h[1]} `);
  }
  const bare = (t: string) => t.replace(/[()]/g, ' ').replace(/^[\s\-/,;:.]+(?=.)|[\s\-/,;:.]+$/g, '').replace(/\s+/g, ' ');
  if (ONE_WORDS.test(bare(s))) return { size: ONE_SIZE, height };
  s = bare(s.replace(/РАЗМЕР[А-Я]{0,10}|РАЗМ\.?|Р-Р\.?|РОСС[А-Я]{0,10}\.?|\bRUS?\b|\bINT\b|\bSIZE\b/g, ' '));
  const tokens = s.split(/[^0-9A-ZА-Я]+/).filter(Boolean);
  const nums = tokens.filter((t) => /^\d+$/.test(t)).map(Number);
  const letters = tokens.filter((t) => !/^\d+$/.test(t)).map(letterIndex);
  if (letters.includes(-1) || !tokens.length) return null;
  // «42, 44, 46, 48» — перечень размеров модели, а не вещь на всех сразу
  if (nums.length > 2 || letters.length > 2) return null;
  const byNumber = nums.length ? numbersToScale(nums, opts) : [];
  if (!byNumber) return null;
  // «L (48)»: буквенный размер точнее
  const found = letters.length ? letters : byNumber;
  return { size: label(SCALE, Math.min(...found), Math.max(...found)), height };
}

/** Все размеры модели одной строкой: «S, M, L, XL», «44;46;48» */
export const isSizeList = (raw: string): boolean => {
  const tokens = clean(raw).split(/[^0-9A-ZА-Я]+/).filter(Boolean);
  return tokens.length > 2 && tokens.every((t) => (/^\d+$/.test(t) ? ruIndex(Number(t)).length > 0 : letterIndex(t) >= 0));
};

const HEIGHTS = HEIGHT_RANGES.map((r) => r.split('–').map(Number) as [number, number]);
/** Типовой рост по номеру из спецодежды: «рост 3-4» — 170–176 */
const GOST = [158, 164, 170, 176, 182, 188];
/** Ростовки шире анкеты: «188–194» — отдельная вещь, а не ещё одна «182–188» */
const GRID = Array.from({ length: 13 }, (_, i) => [140 + i * 6, 146 + i * 6] as [number, number]);

/** Ростовка по справочнику. null — без ограничения по росту, undefined — написано непонятно что. */
export function normalizeHeight(raw: string | null | undefined): string | null | undefined {
  const s = clean(raw ?? '')
    .replace(/^РОСТ[А-Я]{0,10}[.:]?\s*/, '')
    .replace(/СМ\.?$/, '')
    .trim();
  if (!s || /^(-|0|НЕТ|БЕЗ|ЛЮБ|УНИ|ВСЕ|СТАНДАРТ|NONE|ANY)/.test(s)) return null;
  let nums = (s.match(/\d+/g) ?? []).map(Number);
  if (nums.length && nums.length <= 2 && nums.every((n) => n >= 1 && n <= 6)) nums = nums.map((n) => GOST[n - 1]);
  if (!nums.length || nums.length > 2 || nums.some((n) => n < 140 || n > 215)) return undefined;
  let [lo, hi = lo] = nums;
  if (nums.length === 1 && /^ДО/.test(s)) lo = Math.min(HEIGHTS[0][0], hi - 6);
  if (nums.length === 1 && /^(ОТ|СВЫШЕ|БОЛЕЕ|С )/.test(s)) hi = Math.max(HEIGHTS.at(-1)![1], lo + 6);
  if (lo > hi) return undefined;
  // Один рост — ростовка, которая с него начинается: «рост 170» — это 170–176
  const inside = lo === hi ? GRID.filter(([a, b]) => lo >= a && lo < b) : overlap(lo, hi);
  return inside.length ? `${inside[0][0]}–${inside.at(-1)![1]}` : undefined;
}

/** Ростовка подходит, если вещь закрывает хотя бы половину: «167-173» — и 164–170, и 170–176 */
function overlap(lo: number, hi: number) {
  const share = GRID.map(([a, b]) => Math.min(hi, b) - Math.max(lo, a));
  const need = Math.max(1, Math.min(3, Math.max(...share)));
  return GRID.filter((_, i) => share[i] >= need);
}

const plain = (s: string) => clean(s).replace(/\s*([-/])\s*/g, '$1').replace(/^ЕДИНЫЙ$/, '');

/** Размер и рост вещи по справочнику; supplierSize — как их написал поставщик, если это другое написание */
export function normalizeVariant(rawSize: string, rawHeight: string | null | undefined, opts: SizeOptions = {}): { size: string; heightRange: string | null; supplierSize: string | null } | { error: 'size' | 'height' } {
  const h = normalizeHeight(rawHeight);
  const s = normalizeSize(rawSize, opts);
  if (!s) return { error: 'size' };
  if (h === undefined) return { error: 'height' };
  const heightRange = h ?? s.height;
  const written = [rawSize, h ? rawHeight : null].map((x) => x?.trim()).filter(Boolean).join(' / ');
  const same = s.size === ONE_SIZE || plain(written) === plain([s.size, heightRange].filter(Boolean).join(' / '));
  return { size: s.size, heightRange, supplierSize: same ? null : written.slice(0, 60) };
}

// ─── что подходит покупателю ───────────────────────────────────────────

const parts = (value: string) => value.split('–');
/** Размер обуви целиком: дробный «38,5» и двойной «38–39» собираются вокруг таких */
const isShoe = (n: number) => Number.isInteger(n) && n >= 34 && n <= 52;

/** Размеры справочника, которым соответствует вещь: «L–XL» — L и XL. По каждому из них её находит sizeLabels */
export function sizesOf(size: string): string[] {
  const [a, b] = parts(size);
  if (b === undefined) return /^\d+,5$/.test(size) && isShoe(parseInt(size, 10)) ? [String(parseInt(size, 10)), size] : [size];
  const [lo, hi] = [SCALE.indexOf(a), SCALE.indexOf(b)];
  if (lo >= 0 && hi > lo) return SCALE.slice(lo, hi + 1);
  const [x, y] = [Number(a), Number(b)];
  // Обхват головы «56–58» и размер носков «36–41» — одно значение, а не несколько
  return isShoe(x) && isShoe(y) && y > x && y - x <= 2 ? Array.from({ length: y - x + 1 }, (_, i) => String(x + i)) : [size];
}

/** Ростовки справочника, которым соответствует вещь: «170–182» — 170–176 и 176–182 */
export function heightsOf(height: string): string[] {
  const [lo, hi] = parts(height).map(Number);
  const inside = HEIGHT_RANGES.filter((_, i) => HEIGHTS[i][0] >= lo && HEIGHTS[i][1] <= hi);
  return inside.length ? inside : [height];
}

const memo = (make: (key: string) => string[]) => {
  const cache = new Map<string, Set<string>>();
  return (key: string) => {
    let hit = cache.get(key);
    // Ключи приходят и из адреса страницы: чужой мусор память занимать не должен
    if (!hit) {
      hit = new Set(make(key));
      if (cache.size < 200) cache.set(key, hit);
    }
    return hit;
  };
};

const sizeSet = memo((s) => {
  const i = SCALE.indexOf(s);
  if (i >= 0) return SCALE.slice(0, i + 1).flatMap((_, lo) => SCALE.slice(i).map((_, k) => label(SCALE, lo, i + k)));
  const n = Number(s);
  if (!/^\d+$/.test(s) || !isShoe(n)) return [s];
  const pairs = [[n - 1, n], [n, n + 1], [n - 2, n], [n - 1, n + 1], [n, n + 2]].filter((p) => p.every(isShoe));
  return [s, `${s},5`, ...pairs.map((p) => p.join('–'))];
});
const heightSet = memo((height) => {
  const [lo, hi] = parts(height).map(Number);
  if (!GRID.some(([a, b]) => a === lo && b === hi)) return [height];
  return GRID.filter(([a]) => a <= lo).flatMap(([a]) => GRID.filter(([, b]) => b >= hi).map(([, b]) => `${a}–${b}`));
});
/** «xl» — XL, а «единый» остаётся строчным */
const sizeKey = (size: string) => (SCALE.includes(size.toUpperCase()) ? size.toUpperCase() : size);

/** Как может быть записан размер у вещи, подходящей покупателю: для отбора в базе */
export const sizeLabels = (size: string, opts: { oneSize?: boolean } = {}): string[] => [...sizeSet(sizeKey(size)), ...(opts.oneSize ? [ONE_SIZE] : [])];
export const heightLabels = (height: string): string[] => [...heightSet(height)];

export const fitsSize = (size: string, wanted: string | null | undefined) => !wanted || size === ONE_SIZE || sizeSet(sizeKey(wanted)).has(size);
/** Без ростовки вещь подходит любому росту */
export const fitsHeight = (height: string | null | undefined, wanted: string | null | undefined) => !height || !wanted || heightSet(wanted).has(height);

/**
 * На сколько сантиметров вещь не по росту: 0 — подходит (границы ростовки входят в неё, рост 170 — это и 164–170, и 170–176),
 * больше нуля — длиннее, меньше — короче. Без ростовки вещь подходит любому росту.
 */
export function heightGap(range: string | null | undefined, cm: number | null | undefined): number {
  if (!range || !cm) return 0;
  const [lo, hi = lo] = parts(range).map(Number);
  if (!(lo > 0) || !(hi > 0)) return 0;
  return cm < lo ? lo - cm : cm > hi ? hi - cm : 0;
}

/** Крайний рост анкеты: ниже и выше ростовок почти не шьют, поэтому соседнюю ищем дальше. Подшить можно, удлинить нельзя */
const LOW = HEIGHTS[0][0];
const HIGH = HEIGHTS.at(-1)![1];
/** Соседняя ростовка: её предлагаем, если точной нет */
export const isNearHeight = (gap: number, cm: number) => (gap >= 0 ? gap <= (cm < LOW ? 18 : 6) : -gap <= (cm > HIGH ? 12 : 6));
/** Рост вне обычной сетки: у вещи без ростовки длину стоит уточнить */
export const isRareHeight = (cm: number | null | undefined) => Boolean(cm) && (cm! < LOW || cm! > HIGH);
/** Как может быть записана точная или соседняя ростовка: для отбора в базе */
export const heightLabelsNear = (cm: number): string[] =>
  GRID.flatMap(([a], i) => GRID.slice(i).map(([, b]) => `${a}–${b}`)).filter((r) => isNearHeight(heightGap(r, cm), cm));

/** Порядок на витрине: буквенные по шкале, двойной — сразу после своего меньшего, затем обувь по числу */
export function sizeRank(size: string): number {
  const [a, b] = parts(size.toUpperCase());
  const i = SCALE.indexOf(a);
  if (i >= 0) return i + (b ? 0.5 : 0);
  return 100 + (Number(a.replace(',', '.')) || 0) + (b ? 0.25 : 0);
}

/** Размеры товара одной строкой: «S–XL» */
export function sizeSpan(sizes: string[]): string {
  const list = [...new Set(sizes)].sort((a, b) => sizeRank(a) - sizeRank(b));
  if (list.length <= 2 && !list.some((s) => s.includes('–') && list.length > 1)) return list.join(', ');
  return `${parts(list[0])[0]}–${parts(list.at(-1)!).at(-1)}`;
}

/** «Российский 48» — подсказка у размера; у обуви и единого размера её нет */
export function ruSize(size: string): string | null {
  const idx = parts(size).map((p) => SCALE.indexOf(p));
  return idx.some((i) => i < 0) ? null : idx.map((i) => RU_FIRST + i * 2).join('–');
}

/** Взрослая одежда в справочнике — буквами. «116» или «110–116» у вещи значит, что размеры карточки — рост ребёнка */
const byChildHeight = (sizes: string[]) => sizes.some((s) => /^\d{2,3}(–\d{2,3})?$/.test(s) && parseInt(s, 10) >= 62);

/**
 * Детская вещь: по словам в разделе и названии. «Халат для детского врача» и «детский принт» — взрослые, «костюм детский
 * доктор» — игровой: в именительном падеже профессия относится к взрослому, только если это название в кавычках или после
 * запятой. Сомнение — в пользу детской: «48» у неё всё равно станет L, а «116» у взрослой стало бы 5XL.
 */
const PRO =
  '(?:(?:медицинск|городск|областн)[а-я]*\\s+)?(?:врач|доктор|сестр|медсест|работник|медработн|специалист|персонал|медперсонал|стоматолог|ортодонт|хирург|ортопед|педиатр|психиатр|окулист|терапевт|массажист|фельдшер|отделен|кабинет|клиник|больниц|поликлиник|учрежден|центр|сад|лагер|[а-я]*лог|принт|рисун|узор|расцветк)';
const OF_KIDS = new RegExp(`(?:детск|школьн)(?:ого|ой|ому|ую|им|ым|ом|их|ых|ими|ыми)\\s+${PRO}[а-я]*`, 'gi');
const KIDS_PRO = new RegExp(`([«"“„(,;:]\\s*)(?:детск|школьн)(?:ий|ая|ое|ие|ый|ые)\\s+${PRO}[а-я]*`, 'gi');
const KIDS = /детск|школьн|школьни[кц]|реб[её]н|дет(?:и|ям|ей)(?![а-я])|мальчик|для девоч|малыш|подростк|(?:^|[^a-z])kids?(?![a-z])|child/i;
const forKids = (name: string) => KIDS.test(name.replace(OF_KIDS, ' ').replace(KIDS_PRO, '$1 '));

/** Что означают числа в размере — зависит от категории, а у одежды ещё и от того, детская ли она. sizes — размеры, которые у карточки уже есть */
export const sizeKind = (slot: string | null | undefined, name = '', sizes: string[] = []): Pick<SizeOptions, 'shoes' | 'accessory' | 'kids'> => ({
  shoes: slot === 'shoes',
  // Шапочке, как и бейджу, размер одежды не нужен: у неё обхват головы или его нет вовсе
  accessory: slot === 'accessory' || slot === 'headwear',
  kids: (slot !== 'shoes' && forKids(name)) || (slot !== 'shoes' && slot !== 'accessory' && slot !== 'headwear' && byChildHeight(sizes)),
});

/** Подсказка к полю, где поставщик пишет размер */
export const sizeExample = (o: SizeOptions) => (o.shoes ? 'Для обуви — российский размер числом, например 38' : o.accessory ? 'Подойдут 56–58, 57, L или «без размера»' : o.kids ? 'Для детских вещей — рост, например 116 или 110–116' : 'Подойдут L, 48, 48–50 или «без размера»');

/** Таблица размеров одежды из справочника брендов */
export const clothesChart = (chart: unknown): SizeTable | null => (chart as { clothes?: SizeTable } | null)?.clothes ?? null;
