import { Prisma } from '@prisma/client';
import {
  GENDERS, anyForm, anyVowel, articleKey, articleText, colorFixes, colorsOf, corrections, escapeRe, expandSynonyms, genderOf, isBegun, isCommon, joinShades, kindred, normalizeQuery, rootOf, significant, sizesOfWord, specialtiesOf, stem, swapLayout, vocabWords, words,
  type ColorHit, type Gender, type Named,
} from './search-text';

/** Сколько слов запроса участвует в поиске и исправляется по словарю */
export const MAX_FIXED_WORDS = 6;

/** Слова витрины: words — из названий товаров, брендов, категорий и специальностей, по ним исправляются опечатки */
export type Lexicon = { words: string[]; colors: Named[]; specialties: Named[] };

/** like — подстрока, start — с начала слова, form — слово с этой основой и любым окончанием, word — слово целиком */
type Text = { w: string; how: 'like' | 'start' | 'form' | 'word' };
/**
 * Слово запроса: товар подходит, если совпало хоть что-то из этого. В выдаче сначала слово, как его набрали (texts), потом
 * исправленное (fixes), потом однокоренные (root), в конце — просто похожие (similar; begin — с этих букв слово начинается и в названии). gender — о чьей вещи слово, «женские».
 * numbered — у размера: как он выглядит в имени модели, «модель 48»
 */
type Word = { texts: Text[]; fixes: Text[]; root: string | null; similar: string | null; begin: string | null; colors: ColorHit[]; specialties: string[]; gender: Gender | null; article: string | null; sizes: string[]; numbered: string | null };
/** own — слова набрал покупатель, а не подставил словарь синонимов: такие совпадения в выдаче выше */
type Variant = { words: Word[]; own: boolean };
export type SearchPlan = {
  variants: Variant[];
  articles: string[];
  exact: string[];
  near: string[];
  /** Размеры, названные в запросе */
  sizes: string[];
  /** Весь запрос, если в нём есть цвет: товар с таким названием показываем, даже когда этот цвет раскуплен */
  titles: string[];
};

const only = (w: Partial<Word>): Word => ({ texts: [], fixes: [], root: null, similar: null, begin: null, colors: [], specialties: [], gender: null, article: null, sizes: [], numbered: null, ...w });
const isSize = (w: string) => sizesOfWord(w).length > 0;

/**
 * План поиска: варианты строки (как есть, в другой раскладке, с заменой по синонимам), в каждом — значимые слова.
 * Товар подходит, если по какому-то варианту совпали все его слова. Верно написанное слово ищется как есть, в других формах
 * и в однокоренных словах, незнакомое — ещё исправленным и просто похожим: «тапочки» и «майка» — не опечатки в «шапочке» и «маске».
 * Слова из словаря синонимов и исправления — только с начала слова, иначе «топ» находил бы «орТОПедические». Название цвета
 * ищется только целым словом: похожими на «белый» оказались бы и «Белла», и «бельё».
 * wide — второй заход, когда по такому плану на витрине пусто: слова, которые известны только по названиям товаров, ищем и похожими,
 * с тем же началом. «Эластичный костюм» — это и «Костюм с эластаном», но «детский» — не «медицинский», а «многоразовый» —
 * не «одноразовый»: лучше честное «ничего не нашли». Одно слово, пусть и с цветом, размером или полом, так не ищем: белый халат —
 * не замена раскупленному женскому белью
 */
export function planSearch(q: string, lex: Lexicon, wide = false): SearchPlan {
  const norm = normalizeQuery(q);
  // «Р.48» — то же, что «р. 48»
  const base = articleText(norm).replace(/(^| )(р\.|р-р)(?=\d)/g, '$1$2 ');
  const swapped = normalizeQuery(swapLayout(base));
  const variants: Variant[] = [];
  const articles: string[] = [];
  // Все слова понятны — раскладка верная: «скраб» в другой раскладке — «crhf,», и это похоже на «Crocs»
  const readings = isClear(base, lex) ? [base] : isClear(swapped, lex) ? [swapped] : [...new Set([base, swapped])];
  for (const typed of readings) {
    const text = joinShades(typed, lex.colors);
    const all = words(text);
    // Размер уточняет остальные слова. Один, без них, — просто число или буква в названии
    const sized = significant(all.filter((w) => !isSize(w))).length > 0;
    const pick = (ws: string[]) => {
      const main = significant(ws);
      return (sized ? ws.filter((w) => main.includes(w) || isSize(w)) : main).slice(0, MAX_FIXED_WORDS);
    };
    const own = new Map<string, Word>();
    const said = pick(all);
    // В другой раскладке случайных совпадений больше, чем верных: похожее ищем, только если других прочтений нет
    const literal = typed === base || readings.length === 1;
    const names = said.filter((w) => !isSize(w) && !genderOf(w) && !colorsOf(w, lex.colors));
    const guess = { unknown: literal, known: literal && wide && names.length > 1 };
    for (const w of said) own.set(w, sized && isSize(w) ? sizeWord(w, own.get(all[all.indexOf(w) - 1])) : ownWord(w, all, lex, guess));
    for (const str of expandSynonyms(text)) {
      const ws = pick(words(str));
      if (ws.length) variants.push({ words: ws.map((w) => own.get(w) ?? only({ texts: forms(w, 'start') })), own: str === text });
    }
    // Артикул через пробел («MT 1101 TL»). Обычные слова рядом — значит, это не он: «халат 1101» ищется по словам
    const article = all.length > 1 && /[а-я]{4}/.test(typed) ? null : articleKey(typed);
    if (!article) continue;
    articles.push(article);
    if (all.length > 1) variants.push({ words: [only({ article })], own: true });
  }
  const used = variants.slice(0, 16);
  const colors = used.flatMap((v) => v.words.flatMap((w) => w.colors));
  const exact = [...new Set(colors.flatMap((c) => c.exact))];
  return {
    variants: used,
    articles,
    exact,
    near: [...new Set(colors.flatMap((c) => c.near))].filter((id) => !exact.includes(id)),
    sizes: [...new Set(used.flatMap((v) => v.words.flatMap((w) => w.sizes)))],
    titles: colors.length ? [norm, swapped].map((t) => t.replace(/[^a-zа-я0-9]+/g, ' ').trim()).filter(Boolean) : [],
  };
}

/** Слово, смысл которого сайт знает и без названий товаров: синоним, цвет, специальность, пол или размер */
const isOurs = (w: string, all: string[], lex: Lexicon) => isCommon(w) || colorsOf(w, lex.colors) !== null || specialtiesOf(w, all, lex.specialties).length > 0 || genderOf(w) !== null || isSize(w);
/** Слово написано верно: сайт его знает, или в этой либо другой форме оно есть на витрине */
function isSpelled(w: string, all: string[], lex: Lexicon) {
  if (lex.words.includes(w) || isOurs(w, all, lex)) return true;
  const base = stem(w);
  // «Бельй» и «серыи» — не формы «белья» и «серого», а цвет с опечаткой
  return lex.words.some((v) => v.startsWith(base.slice(0, 3)) && stem(v) === base && !colorsOf(v, lex.colors)) && !colorFixes(w, lex.colors).length;
}
const isClear = (q: string, lex: Lexicon) => significant(words(joinShades(q, lex.colors))).every((w, _, all) => /^\d+$/.test(w) || isSpelled(w, all, lex));
/** Исправлять нечего: слово написано верно или это часть слова из названий или синонима — его ещё набирают */
export const isKnown = (w: string, all: string[], lex: Lexicon) => isSpelled(w, all, lex) || isBegun(w) || lex.words.some((v) => v.includes(w));

/** Специальности, о которых говорит слово целиком или его начало: «хирургический», «медсестринский». «Хирургичка» — это костюм */
function jobsOf(w: string, all: string[], lex: Lexicon): string[] {
  const ids = specialtiesOf(w, all, lex.specialties);
  if (ids.length || isCommon(w)) return ids;
  const job = lex.specialties.flatMap((s) => vocabWords(s.name)).map(stem).find((x) => w.startsWith(x));
  return job ? specialtiesOf(job, all, lex.specialties) : [];
}

/**
 * after — слово запроса перед размером. «Актив 48» — имя модели, если стоит в названии так же, подряд. После названия вещи («халат 48»),
 * слова о поле («брюки женские 48») и другого размера, в диапазоне («48-50», «48/170») и в перечне («48, 50») это и в названии размер
 */
function sizeWord(w: string, after?: Word) {
  const names = after && !after.sizes.length && !after.gender ? [...after.texts, ...after.fixes].map((t) => t.w) : [];
  const isName = /^\d+$/.test(w) && names.length > 0 && !names.some(isCommon);
  return only({ texts: [{ w, how: 'word' }], sizes: sizesOfWord(w), article: articleKey(w), numbered: isName ? `(${names.map(anyVowel).join('|')})[a-zа-я]*[^a-zа-я0-9]+${w}(?![a-zа-я0-9]|[-–/]\\d|[,;и ]+\\d\\d(?![0-9%]))` : null });
}

/** Слово и другие его формы. Короткое ищем с начала: «топ» есть в каждом «ортопедическом». Длинную основу — тоже: «хирурга» — это и «хирургическая» */
function forms(w: string, how: 'like' | 'start' = w.length <= 3 ? 'start' : 'like'): Text[] {
  const base = stem(w);
  return [{ w, how }, ...(base === w ? [] : [{ w: base, how: base.length > 4 ? 'start' : 'form' } as Text])];
}

/** guess — искать ли и похожие слова: для незнакомого и для того, что известно только по названиям товаров */
function ownWord(w: string, all: string[], lex: Lexicon, guess: { unknown: boolean; known: boolean }): Word {
  const article = articleKey(w);
  const color = colorsOf(w, lex.colors);
  if (color) return only({ colors: [color], article });
  const jobs = jobsOf(w, all, lex);
  const startOf = (x: string): Text => ({ w: x, how: 'start' });
  const root = rootOf(w);
  // Число похожим не ищем: «1101» и «1100» — разные модели
  const similar = w.length > 3 && !/\d/.test(w) ? w : null;
  if (isSpelled(w, all, lex)) {
    const close = guess.known && !isOurs(w, all, lex) ? similar : null;
    return only({
      texts: [w, ...kindred(w)].flatMap((x) => forms(x, x === w ? undefined : 'start')),
      root,
      similar: close,
      // «Лето» — и «летний», но «карманы» — не «Кармен»
      begin: close && close.slice(0, Math.min(5, close.length - 1)),
      specialties: jobs,
      gender: genderOf(w),
      article,
    });
  }
  const known = isKnown(w, all, lex);
  const fixes = known ? [] : corrections(w, lex.words);
  // Ошиблись в цвете — ищем как цвет, по наличию, а не как слово в названии
  const colors = (known ? [] : [...colorFixes(w, lex.colors), ...fixes]).flatMap((f) => colorsOf(f, lex.colors) ?? []);
  return only({
    texts: [{ w, how: w.length <= 3 ? 'start' : 'like' }],
    fixes: fixes.filter((f) => !colorsOf(f, lex.colors)).map(startOf),
    // Начало слова с ошибкой ни о чём не говорит
    root: fixes.length ? null : root,
    similar: guess.unknown ? similar : null,
    colors: [...new Map(colors.map((c) => [c.text, c])).values()],
    specialties: [...jobs, ...fixes.flatMap((f) => specialtiesOf(f, all, lex.specialties))],
    article,
  });
}

// ─── SQL ────────────────────────────────────────────────────────────────

const any = (list: Prisma.Sql[]) => (list.length ? Prisma.sql`(${Prisma.join(list, ' OR ')})` : Prisma.sql`FALSE`);
const every = (list: Prisma.Sql[]) => Prisma.sql`(${Prisma.join(list, ' AND ')})`;
const startsWith = (col: Prisma.Sql, re: string) => Prisma.sql`${col} ~ ${`(^|[^a-zа-я0-9])${re}`}`;
const matches = (col: Prisma.Sql, { w, how }: Text) => {
  if (how === 'like') return Prisma.sql`${col} LIKE ${`%${w.replace(/[%_\\]/g, '\\$&')}%`}`;
  return startsWith(col, how === 'form' ? anyForm(w) : how === 'word' ? `${escapeRe(w)}(?![a-zа-я0-9])` : anyVowel(w));
};
const inColors = (ids: string[], inStock: boolean) =>
  Prisma.sql`p.id IN (SELECT "productId" FROM product_variants WHERE "colorId" = ANY(${ids}::uuid[])${inStock ? Prisma.sql` AND available > 0` : Prisma.empty})`;
const inSizes = (sizes: string[]) => Prisma.sql`p.id IN (SELECT "productId" FROM product_variants WHERE size = ANY(${sizes}) AND available > 0)`;
/** Внутри кавычек: открывающая стоит не после слова, и до искомого их не закрыли */
const QUOTED = '(^|[^a-zа-я0-9.!?)»”"])[«„“"]([^«»„“”"]*[^a-zа-я0-9«»„“”"])?';

const TITLE = Prisma.sql`p.title`;
/** Второе и следующие слова названия, с учётом больших букв */
const LATER = '^[^ ]+ (.*[^A-Za-zА-Яа-я0-9])?';
const inTitle = (texts: Text[]) => any(texts.map((t) => matches(TITLE, t)));

/**
 * Совпадение по названию, цвету или размеру — оно важнее бренда и категории. Цвет и размер — только те, что есть в наличии. Слово
 * в названии говорит о цвете, если такой цвет у товара бывает: «Халат белый» с распроданным белым по запросу «белый» не показываем.
 * Не бывает, слово стоит в кавычках или с большой буквы посреди названия — значит, это имя: находятся розовый «Белый ангел»,
 * белый «Персик» и белый «Костюм Графит женский».
 */
const titled = (w: Word) =>
  any([
    inTitle(w.texts),
    ...(w.sizes.length ? [inSizes(w.sizes)] : []),
    ...w.colors.flatMap((c) => {
      const ids = [...c.exact, ...c.near];
      const named = startsWith(TITLE, c.text);
      const isName = [Prisma.sql`NOT ${inColors(ids, false)}`, Prisma.sql`${TITLE} ~ ${QUOTED + c.text}`, ...(c.name ? [Prisma.sql`p.written ~ ${LATER + c.name}`] : [])];
      return ids.length ? [inColors(ids, true), every([named, any(isName)])] : [named];
    }),
  ]);
/** Похожее слово в названии. Цвет, в котором ошиблись, так не ищем: он уже проверен по наличию */
const similar = (w: Word) => (w.similar ? every([Prisma.sql`${w.similar} <% ${TITLE}`, ...(w.begin ? [startsWith(TITLE, w.begin)] : []), ...w.colors.map((c) => Prisma.sql`NOT ${startsWith(TITLE, c.text)}`)]) : Prisma.sql`FALSE`);
/** Однокоренное слово в названии; «женские» — и у вещи, которая женская по карточке: «Сабо ортопедические» */
const cognate = (w: Word) => any([...(w.root ? [startsWith(TITLE, w.root)] : []), ...(w.gender ? [Prisma.sql`p.gender = ${w.gender}`] : [])]);
/** К словам о поле подходит и унисекс, если по названию вещь не для других */
const unisex = (w: Word) => (w.gender ? every([Prisma.sql`p.gender = 'unisex'`, Prisma.sql`NOT ${startsWith(TITLE, GENDERS[w.gender === 'female' ? 'male' : 'female'])}`]) : Prisma.sql`FALSE`);
/** Число из запроса — в названии после того же слова, то есть в имени модели */
const numbered = (w: Word) => (w.numbered ? startsWith(TITLE, w.numbered) : Prisma.sql`FALSE`);

const ARTICLE = (col: string) => Prisma.raw(`translate(lower(${col}), 'ё-_/. ', 'е')`);
/** Артикул целиком, а от четырёх знаков — и по началу. Одни цифры — ещё и без букв впереди: «1101» — это и «MT-1101» */
const byArticle = (key: string) => {
  const has = (col: Prisma.Sql) => (key.length < 4 ? Prisma.sql`${col} = ${key}` : startsWithKey(col, key));
  return any([has(ARTICLE('p."externalId"')), Prisma.sql`p.id IN (SELECT "productId" FROM product_variants WHERE ${has(ARTICLE('sku'))})`]);
};
const startsWithKey = (col: Prisma.Sql, key: string) => (/^\d+$/.test(key) ? Prisma.sql`${col} ~ ${`^[^0-9]*${key}`}` : Prisma.sql`starts_with(${col}, ${key})`);

const other = (w: Word) => {
  const name = Prisma.sql`translate(lower(name), 'ё', 'е')`;
  const named = [...[...w.texts, ...w.fixes].map((t) => matches(name, t)), ...w.colors.map((c) => startsWith(name, c.text))];
  return any([
    ...(named.length ? [Prisma.sql`p."brandId" IN (SELECT id FROM brands WHERE ${any(named)})`, Prisma.sql`p."categoryId" IN (SELECT id FROM categories WHERE ${any(named)})`] : []),
    ...(w.specialties.length ? [Prisma.sql`p.id IN (SELECT "productId" FROM product_specialties WHERE "specialtyId" = ANY(${w.specialties}::uuid[]))`] : []),
    ...(w.article ? [byArticle(w.article)] : []),
  ]);
};

/**
 * Один запрос на весь план. Одни и те же слова повторяются почти в каждом варианте строки, поэтому каждое проверяется
 * один раз (столбцы t, f, c, u, o и s), а варианты складываются уже из ответов; OFFSET 0 не даёт планировщику считать их заново.
 * rank: 0 — артикул модели целиком (его видно на странице товара), 1 — артикул размера. Дальше решает первое отличие:
 * набрали имя этой модели с числом (byName); где нашлись слова (steps); есть названный размер, а не только число в названии;
 * тот самый цвет, близкий или только слово в названии. skuColor — цвет вещи, артикул размера которой набрали; bySize — есть
 * названный размер, и это не число из имени модели. forAll — просили женское или мужское, а подошёл только унисекс.
 */
export function searchSql(plan: SearchPlan): Prisma.Sql {
  const unique = [...new Map(plan.variants.flatMap((v) => v.words).map((w) => [JSON.stringify(w), w]))];
  const at = new Map(unique.map(([key], i) => [key, i]));
  const col = (prefix: string, w: Word) => Prisma.raw(`${prefix}${at.get(JSON.stringify(w))}`);
  const checks: Record<string, (w: Word) => Prisma.Sql> = { t: titled, f: (w) => inTitle(w.fixes), c: cognate, u: unisex, o: other, s: similar };
  const columns = unique.flatMap(([, w]) => Object.entries(checks).map(([x, check]) => Prisma.sql`${check(w)} AS ${col(x, w)}`));
  const sized = unique.flatMap(([, w]) => (w.sizes.length ? [w] : []));
  /** Варианты, у которых по каждому слову верно хоть что-то из названных столбцов */
  const found = (variants: Variant[], prefixes: string) => any(variants.map((v) => every(v.words.map((w) => any([...prefixes].map((x) => col(x, w)))))));
  const own = plan.variants.filter((v) => v.own);
  // Слова запроса в названии: как набраны, исправленные, однокоренные; то же и ещё бренд, категория, специальность и синонимы.
  // Унисекс — после всех вещей названного пола: «Хирургичка мужская» по запросу «мужской костюм» выше костюма для всех. Дальше — просто похожие
  const steps = [Prisma.sql`whole OR ${found(own, 't')}`, found(own, 'tf'), found(own, 'tfc'), found(plan.variants, 'tfo'), found(plan.variants, 'tfco'), found(own, 'tfcu'), found(plan.variants, 'tfcuo')];
  const asked = [...plan.exact, ...plan.near];
  const yes = (ids: string[]) => (ids.length ? inColors(ids, true) : Prisma.sql`FALSE`);
  return Prisma.sql`
    SELECT id, article IS NULL AND NOT whole AND NOT ${found(plan.variants, 'tfcos')} AS "forAll", "byColor", "bySize", CASE WHEN article = 1 THEN "skuColor" END AS "skuColor",
      COALESCE(article, 2 + (CASE WHEN "byName" THEN 0 ELSE 48 END) + 6 * (CASE ${Prisma.join(steps.map((x, i) => Prisma.sql`WHEN ${x} THEN ${i}::int`), ' ')} ELSE 7 END)
        + (CASE WHEN "bySize" THEN 0 ELSE 3 END) + (CASE WHEN "exactColor" THEN 0 WHEN "byColor" THEN 1 ELSE 2 END)) AS rank
    FROM (
      SELECT p.id, sku."colorId" AS "skuColor", CASE WHEN ${ARTICLE('p."externalId"')} = ANY(${plan.articles}) THEN 0 WHEN sku."colorId" IS NOT NULL THEN 1 END AS article,
        ${plan.titles.length ? Prisma.sql`trim(regexp_replace(p.title, '[^a-zа-я0-9]+', ' ', 'g')) = ANY(${plan.titles})` : Prisma.sql`FALSE`} AS whole,
        ${yes(asked)} AS "byColor", ${yes(plan.exact)} AS "exactColor", ${any(sized.map((w) => every([inSizes(w.sizes), Prisma.sql`NOT ${numbered(w)}`])))} AS "bySize",
        ${any(sized.map(numbered))} AS "byName", ${Prisma.join(columns)}
      FROM (SELECT id, "brandId", "categoryId", "externalId", gender::text, translate(lower(title), 'ё', 'е') AS title, translate(title, 'ёЁ', 'еЕ') AS written FROM products WHERE "moderationStatus" = 'published' OFFSET 0) p
      LEFT JOIN (
        SELECT DISTINCT ON ("productId") "productId", "colorId" FROM product_variants
        WHERE ${plan.articles.length ? Prisma.sql`${ARTICLE('sku')} = ANY(${plan.articles})` : Prisma.sql`FALSE`} ORDER BY "productId", available > 0 DESC, id
      ) sku ON sku."productId" = p.id
      OFFSET 0
    ) q
    WHERE article IS NOT NULL OR whole OR ${found(plan.variants, 'tfcuos')}
    ORDER BY rank, id
    LIMIT 2000`;
}
