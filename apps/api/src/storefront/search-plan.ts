import { Prisma } from '@prisma/client';
import {
  anyForm, articleKey, articleText, colorFixes, colorsOf, corrections, escapeRe, expandSynonyms, isBegun, isCommon, joinShades, kindred, normalizeQuery, significant, sizesOfWord, specialtiesOf, stem, swapLayout, words,
  type ColorHit, type Named,
} from './search-text';

/** Сколько слов запроса участвует в поиске и исправляется по словарю */
export const MAX_FIXED_WORDS = 6;

/** Слова витрины: words — из названий товаров, брендов, категорий и специальностей, по ним исправляются опечатки */
export type Lexicon = { words: string[]; colors: Named[]; specialties: Named[] };

/** like — подстрока, start — с начала слова, form — слово с этой основой и любым окончанием, word — слово целиком */
type Text = { w: string; how: 'like' | 'start' | 'form' | 'word' };
/** Слово запроса: товар подходит, если совпало хоть что-то из этого. similar — похожее слово в названии: последнее, что показываем */
type Word = { texts: Text[]; similar: string | null; colors: ColorHit[]; specialties: string[]; article: string | null; sizes: string[] };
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

const only = (w: Partial<Word>): Word => ({ texts: [], similar: null, colors: [], specialties: [], article: null, sizes: [], ...w });
const isSize = (w: string) => sizesOfWord(w).length > 0;

/**
 * План поиска: варианты строки (как есть, в другой раскладке, с заменой по синонимам), в каждом — значимые слова.
 * Товар подходит, если по какому-то варианту совпали все его слова. Верно написанное слово ищется как есть и в других формах,
 * незнакомое — ещё исправленным и просто похожим: «тапочки» и «майка» — не опечатки в «шапочке» и «маске». Слова из словаря
 * синонимов и исправления — только с начала слова, иначе «топ» находил бы «орТОПедические». Название цвета ищется только
 * целым словом: похожими на «белый» оказались бы и «Белла», и «бельё».
 */
export function planSearch(q: string, lex: Lexicon): SearchPlan {
  const norm = normalizeQuery(q);
  const base = articleText(norm);
  const swapped = normalizeQuery(swapLayout(base));
  const variants: Variant[] = [];
  const articles: string[] = [];
  // Все слова понятны — раскладка верная: «скраб» в другой раскладке — «crhf,», и это похоже на «Crocs»
  for (const typed of isClear(base, lex) ? [base] : isClear(swapped, lex) ? [swapped] : new Set([base, swapped])) {
    const text = joinShades(typed, lex.colors);
    const all = words(text);
    // Размер уточняет остальные слова. Один, без них, — просто число или буква в названии
    const sized = significant(all.filter((w) => !isSize(w))).length > 0;
    const pick = (ws: string[]) => {
      const main = significant(ws);
      return (sized ? ws.filter((w) => main.includes(w) || isSize(w)) : main).slice(0, MAX_FIXED_WORDS);
    };
    const own = new Map(pick(all).map((w) => [w, sized && isSize(w) ? sizeWord(w) : ownWord(w, all, lex, typed === base)]));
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

/** Слово написано верно: в этой или другой форме оно есть на витрине, среди синонимов, цветов, специальностей или размеров */
function isSpelled(w: string, all: string[], lex: Lexicon) {
  if (isCommon(w) || lex.words.includes(w) || colorsOf(w, lex.colors) || specialtiesOf(w, all, lex.specialties).length || isSize(w)) return true;
  const base = stem(w);
  // «Бельй» и «серыи» — не формы «белья» и «серого», а цвет с опечаткой
  return lex.words.some((v) => v.startsWith(base) && stem(v) === base && !colorsOf(v, lex.colors)) && !colorFixes(w, lex.colors).length;
}
const isClear = (q: string, lex: Lexicon) => significant(words(joinShades(q, lex.colors))).every((w, _, all) => /^\d+$/.test(w) || isSpelled(w, all, lex));
/** Исправлять нечего: слово написано верно или это часть слова из названий или синонима — его ещё набирают */
export const isKnown = (w: string, all: string[], lex: Lexicon) => isSpelled(w, all, lex) || isBegun(w) || lex.words.some((v) => v.includes(w));

const sizeWord = (w: string) => only({ texts: [{ w, how: 'word' }], sizes: sizesOfWord(w), article: articleKey(w) });

/** Слово и другие его формы. Короткое ищем с начала: «топ» есть в каждом «ортопедическом». Длинную основу — тоже: «хирурга» — это и «хирургическая» */
function forms(w: string, how: 'like' | 'start' = w.length <= 3 ? 'start' : 'like'): Text[] {
  const base = stem(w);
  return [{ w, how }, ...(base === w ? [] : [{ w: base, how: base.length > 4 ? 'start' : 'form' } as Text])];
}

/** guess — искать и похожие слова: в другой раскладке случайных совпадений больше, чем верных */
function ownWord(w: string, all: string[], lex: Lexicon, guess: boolean): Word {
  const article = articleKey(w);
  const color = colorsOf(w, lex.colors);
  if (color) return only({ colors: [color], article });
  const specialties = specialtiesOf(w, all, lex.specialties);
  if (isSpelled(w, all, lex)) return only({ texts: [w, ...kindred(w)].flatMap((x) => forms(x, x === w ? undefined : 'start')), specialties, article });
  const known = isKnown(w, all, lex);
  const fixes = known ? [] : corrections(w, lex.words);
  // Ошиблись в цвете — ищем как цвет, по наличию, а не как слово в названии
  const colors = (known ? [] : [...colorFixes(w, lex.colors), ...fixes]).flatMap((f) => colorsOf(f, lex.colors) ?? []);
  return only({
    texts: [{ w, how: w.length <= 3 ? 'start' : 'like' }, ...fixes.filter((f) => !colorsOf(f, lex.colors)).map((f): Text => ({ w: f, how: 'start' }))],
    // Число похожим не ищем: «1101» и «1100» — разные модели
    similar: guess && w.length > 3 && !/\d/.test(w) ? w : null,
    colors: [...new Map(colors.map((c) => [c.text, c])).values()],
    specialties: fixes.flatMap((f) => specialtiesOf(f, all, lex.specialties)),
    article,
  });
}

// ─── SQL ────────────────────────────────────────────────────────────────

const any = (list: Prisma.Sql[]) => (list.length ? Prisma.sql`(${Prisma.join(list, ' OR ')})` : Prisma.sql`FALSE`);
const every = (list: Prisma.Sql[]) => Prisma.sql`(${Prisma.join(list, ' AND ')})`;
const startsWith = (col: Prisma.Sql, re: string) => Prisma.sql`${col} ~ ${`(^|[^a-zа-я0-9])${re}`}`;
const matches = (col: Prisma.Sql, { w, how }: Text) => {
  if (how === 'like') return Prisma.sql`${col} LIKE ${`%${w.replace(/[%_\\]/g, '\\$&')}%`}`;
  return startsWith(col, how === 'form' ? anyForm(w) : how === 'word' ? `${escapeRe(w)}(?![a-zа-я0-9])` : escapeRe(w));
};
const inColors = (ids: string[], inStock: boolean) =>
  Prisma.sql`p.id IN (SELECT "productId" FROM product_variants WHERE "colorId" = ANY(${ids}::uuid[])${inStock ? Prisma.sql` AND available > 0` : Prisma.empty})`;
const inSizes = (sizes: string[]) => Prisma.sql`p.id IN (SELECT "productId" FROM product_variants WHERE size = ANY(${sizes}) AND available > 0)`;
/** Внутри кавычек: открывающая стоит не после слова, и до искомого их не закрыли */
const QUOTED = '(^|[^a-zа-я0-9.!?)»”"])[«„“"]([^«»„“”"]*[^a-zа-я0-9«»„“”"])?';

/**
 * Совпадение по названию, цвету или размеру — оно важнее бренда и категории. Цвет и размер — только те, что есть в наличии. Слово
 * в названии говорит о цвете, если такой цвет у товара бывает: «Халат белый» с распроданным белым по запросу «белый» не показываем.
 * Не бывает или слово стоит в кавычках — значит, это имя: розовый «Белый ангел» и белый «Персик» находятся.
 */
const titled = (w: Word) =>
  any([
    ...w.texts.map((t) => matches(Prisma.sql`p.title`, t)),
    ...(w.sizes.length ? [inSizes(w.sizes)] : []),
    ...w.colors.flatMap((c) => {
      const ids = [...c.exact, ...c.near];
      const named = startsWith(Prisma.sql`p.title`, c.text);
      return ids.length ? [inColors(ids, true), Prisma.sql`(${named} AND (NOT ${inColors(ids, false)} OR p.title ~ ${QUOTED + c.text}))`] : [named];
    }),
  ]);
/** Похожее слово в названии. Цвет, в котором ошиблись, так не ищем: он уже проверен по наличию */
const similar = (w: Word) => every([Prisma.sql`${w.similar} <% p.title`, ...w.colors.map((c) => Prisma.sql`NOT ${startsWith(Prisma.sql`p.title`, c.text)}`)]);

const ARTICLE = (col: string) => Prisma.raw(`translate(lower(${col}), 'ё-_/. ', 'е')`);
/** Артикул целиком, а от четырёх знаков — и по началу. Одни цифры — ещё и без букв впереди: «1101» — это и «MT-1101» */
const byArticle = (key: string) => {
  const has = (col: Prisma.Sql) => (key.length < 4 ? Prisma.sql`${col} = ${key}` : startsWithKey(col, key));
  return any([has(ARTICLE('p."externalId"')), Prisma.sql`p.id IN (SELECT "productId" FROM product_variants WHERE ${has(ARTICLE('sku'))})`]);
};
const startsWithKey = (col: Prisma.Sql, key: string) => (/^\d+$/.test(key) ? Prisma.sql`${col} ~ ${`^[^0-9]*${key}`}` : Prisma.sql`starts_with(${col}, ${key})`);

const other = (w: Word) => {
  const name = Prisma.sql`translate(lower(name), 'ё', 'е')`;
  const named = [...w.texts.map((t) => matches(name, t)), ...w.colors.map((c) => startsWith(name, c.text))];
  return any([
    ...(named.length ? [Prisma.sql`p."brandId" IN (SELECT id FROM brands WHERE ${any(named)})`, Prisma.sql`p."categoryId" IN (SELECT id FROM categories WHERE ${any(named)})`] : []),
    ...(w.specialties.length ? [Prisma.sql`p.id IN (SELECT "productId" FROM product_specialties WHERE "specialtyId" = ANY(${w.specialties}::uuid[]))`] : []),
    ...(w.article ? [byArticle(w.article)] : []),
  ]);
};

/**
 * Один запрос на весь план. Одни и те же слова повторяются почти в каждом варианте строки, поэтому каждое проверяется
 * один раз (столбцы t, o и s), а варианты складываются уже из ответов; OFFSET 0 не даёт планировщику считать их заново.
 * rank: 0 — артикул модели целиком (его видно на странице товара), 1 — артикул размера; дальше — совпало в названии (2–4),
 * только по бренду, категории, специальности и синониму (5–7) или просто похоже (8–10); внутри — сначала тот самый цвет,
 * потом близкий, потом цвет только словом в названии. skuColor — цвет вещи, артикул размера которой набрали.
 */
export function searchSql(plan: SearchPlan): Prisma.Sql {
  const unique = [...new Map(plan.variants.flatMap((v) => v.words).map((w) => [JSON.stringify(w), w]))];
  const at = new Map(unique.map(([key], i) => [key, i]));
  const col = (prefix: string, w: Word) => Prisma.raw(`${prefix}${at.get(JSON.stringify(w))}`);
  const columns = unique.flatMap(([, w]) => [Prisma.sql`${titled(w)} AS ${col('t', w)}, ${other(w)} AS ${col('o', w)}`, ...(w.similar ? [Prisma.sql`${similar(w)} AS ${col('s', w)}`] : [])]);
  /** Варианты, у которых по каждому слову верно хоть что-то из названных столбцов */
  const found = (variants: Variant[], prefixes: string) =>
    any(variants.map((v) => every(v.words.map((w) => any([...prefixes].filter((x) => x !== 's' || w.similar).map((x) => col(x, w)))))));
  const asked = [...plan.exact, ...plan.near];
  const yes = (ids: string[]) => (ids.length ? inColors(ids, true) : Prisma.sql`FALSE`);
  return Prisma.sql`
    SELECT id, "byColor", "bySize", CASE WHEN article = 1 THEN "skuColor" END AS "skuColor",
      COALESCE(article, (CASE WHEN whole OR ${found(plan.variants.filter((v) => v.own), 't')} THEN 2 WHEN ${found(plan.variants, 'to')} THEN 5 ELSE 8 END) + (CASE WHEN "exactColor" THEN 0 WHEN "byColor" THEN 1 ELSE 2 END)) AS rank
    FROM (
      SELECT p.id, sku."colorId" AS "skuColor", CASE WHEN ${ARTICLE('p."externalId"')} = ANY(${plan.articles}) THEN 0 WHEN sku."colorId" IS NOT NULL THEN 1 END AS article,
        ${plan.titles.length ? Prisma.sql`trim(regexp_replace(p.title, '[^a-zа-я0-9]+', ' ', 'g')) = ANY(${plan.titles})` : Prisma.sql`FALSE`} AS whole,
        ${yes(asked)} AS "byColor", ${yes(plan.exact)} AS "exactColor", ${plan.sizes.length ? inSizes(plan.sizes) : Prisma.sql`FALSE`} AS "bySize", ${Prisma.join(columns)}
      FROM (SELECT id, "brandId", "categoryId", "externalId", translate(lower(title), 'ё', 'е') AS title FROM products WHERE "moderationStatus" = 'published' OFFSET 0) p
      LEFT JOIN (
        SELECT DISTINCT ON ("productId") "productId", "colorId" FROM product_variants
        WHERE ${plan.articles.length ? Prisma.sql`${ARTICLE('sku')} = ANY(${plan.articles})` : Prisma.sql`FALSE`} ORDER BY "productId", available > 0 DESC, id
      ) sku ON sku."productId" = p.id
      OFFSET 0
    ) q
    WHERE article IS NOT NULL OR whole OR ${found(plan.variants, 'tos')}
    ORDER BY rank, id
    LIMIT 2000`;
}
