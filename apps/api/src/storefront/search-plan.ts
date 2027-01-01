import { Prisma } from '@prisma/client';
import { articleKey, colorFixes, colorsOf, corrections, escapeRe, expandSynonyms, joinShades, normalizeQuery, significant, specialtiesOf, swapLayout, words, type ColorHit, type Named } from './search-text';

/** Сколько слов запроса участвует в поиске и исправляется по словарю */
export const MAX_FIXED_WORDS = 6;

/** Слова витрины: words — из названий товаров, брендов, категорий и специальностей, по ним исправляются опечатки */
export type Lexicon = { words: string[]; colors: Named[]; specialties: Named[] };

/** fuzzy — подстрока или похожее слово, like — только подстрока, start — с начала слова */
type Text = { w: string; how: 'fuzzy' | 'like' | 'start' };
/** Слово запроса: товар подходит, если совпало хоть что-то из этого */
type Word = { texts: Text[]; colors: ColorHit[]; specialties: string[]; article: string | null };
/** own — слова набрал покупатель, а не подставил словарь синонимов: такие совпадения в выдаче выше */
type Variant = { words: Word[]; own: boolean };
export type SearchPlan = { variants: Variant[]; articles: string[]; exact: string[]; near: string[] };

const only = (w: Partial<Word>): Word => ({ texts: [], colors: [], specialties: [], article: null, ...w });

/**
 * План поиска: варианты строки (как есть, в другой раскладке, с заменой по синонимам), в каждом — значимые слова.
 * Товар подходит, если по какому-то варианту совпали все его слова. Слова, набранные покупателем (от 4 букв), ищутся
 * нестрого (подстрока, похожее слово); слова из словаря синонимов и исправления — только с начала слова,
 * иначе «топ» находил бы «орТОПедические», а «хирургичка» — «шапочку хирургическую». Название цвета ищется только
 * целым словом: похожими на «белый» оказались бы и «Белла», и «бельё».
 */
export function planSearch(q: string, lex: Lexicon): SearchPlan {
  const base = normalizeQuery(q);
  const variants: Variant[] = [];
  const articles: string[] = [];
  for (const typed of new Set([base, normalizeQuery(swapLayout(base))])) {
    const text = joinShades(typed, lex.colors);
    const all = words(text);
    const own = new Map(all.map((w) => [w, ownWord(w, all, lex)]));
    for (const str of expandSynonyms(text)) {
      const ws = significant(words(str)).slice(0, MAX_FIXED_WORDS);
      if (ws.length) variants.push({ words: ws.map((w) => own.get(w) ?? only({ texts: [{ w, how: 'start' }] })), own: str === text });
    }
    // Артикул через пробел («MT 1101 TL»). Обычные слова рядом — значит, это не он: «халат 1101» ищется по словам
    const article = all.length > 1 && /[а-я]{4}/.test(typed) ? null : articleKey(typed);
    if (!article) continue;
    articles.push(article);
    if (all.length > 1) variants.push({ words: [only({ article })], own: true });
  }
  const colors = variants.flatMap((v) => v.words.flatMap((w) => w.colors));
  const exact = [...new Set(colors.flatMap((c) => c.exact))];
  return { variants: variants.slice(0, 16), articles, exact, near: [...new Set(colors.flatMap((c) => c.near))].filter((id) => !exact.includes(id)) };
}

/** Слово есть в названиях или это цвет или специальность: опечатки в нём нет */
export const isKnown = (w: string, all: string[], lex: Lexicon) => lex.words.some((v) => v.includes(w)) || !!colorsOf(w, lex.colors) || specialtiesOf(w, all, lex.specialties).length > 0;

function ownWord(w: string, all: string[], lex: Lexicon): Word {
  const article = articleKey(w);
  const color = colorsOf(w, lex.colors);
  if (color) return only({ colors: [color], article });
  const specialties = specialtiesOf(w, all, lex.specialties);
  // Число похожим не ищем: «1101» и «1100» — разные модели. Короткое слово — с начала: «топ» есть в каждом «ортопедическом»
  const texts: Text[] = [{ w, how: w.length <= 3 ? 'start' : /\d/.test(w) ? 'like' : 'fuzzy' }];
  if (specialties.length) return only({ texts, specialties, article });
  const known = lex.words.some((v) => v.includes(w));
  const fixes = known ? [] : corrections(w, lex.words);
  return only({
    texts: [...texts, ...fixes.map((f): Text => ({ w: f, how: 'start' }))],
    colors: known ? [] : colorFixes(w, lex.colors).flatMap((f) => colorsOf(f, lex.colors) ?? []),
    specialties: fixes.flatMap((f) => specialtiesOf(f, all, lex.specialties)),
    article,
  });
}

// ─── SQL ────────────────────────────────────────────────────────────────

const any = (list: Prisma.Sql[]) => (list.length ? Prisma.sql`(${Prisma.join(list, ' OR ')})` : Prisma.sql`FALSE`);
const every = (list: Prisma.Sql[]) => Prisma.sql`(${Prisma.join(list, ' AND ')})`;
const startsWith = (col: Prisma.Sql, re: string) => Prisma.sql`${col} ~ ${`(^|[^a-zа-я0-9])${re}`}`;
/** similar — искать и похожие слова: так ищем только в названии товара */
const matches = (col: Prisma.Sql, { w, how }: Text, similar: boolean) => {
  if (how === 'start') return startsWith(col, escapeRe(w));
  const like = Prisma.sql`${col} LIKE ${`%${w.replace(/[%_\\]/g, '\\$&')}%`}`;
  return how === 'fuzzy' && similar ? Prisma.sql`(${like} OR ${w} <% ${col})` : like;
};
const inColors = (ids: string[], inStock: boolean) =>
  Prisma.sql`p.id IN (SELECT "productId" FROM product_variants WHERE "colorId" = ANY(${ids}::uuid[])${inStock ? Prisma.sql` AND available > 0` : Prisma.empty})`;

/**
 * Совпадение по названию или цвету — оно важнее бренда и категории. Цвет — только тот, что есть в наличии. Слово в названии
 * говорит о цвете, если такой цвет у товара бывает: «Халат белый» с распроданным белым по запросу «белый» не показываем.
 * Не бывает — значит, это имя: розовый «Белый ангел» находится.
 */
const titled = (w: Word) =>
  any([
    ...w.texts.map((t) => matches(Prisma.sql`p.title`, t, true)),
    ...w.colors.flatMap((c) => {
      const ids = [...c.exact, ...c.near];
      const named = startsWith(Prisma.sql`p.title`, c.text);
      return ids.length ? [inColors(ids, true), Prisma.sql`(${named} AND NOT ${inColors(ids, false)})`] : [named];
    }),
  ]);

const ARTICLE = (col: string) => Prisma.raw(`translate(lower(${col}), 'ё-_/. ', 'е')`);
/** Артикул целиком, а от четырёх знаков — и по началу. Одни цифры — ещё и без букв впереди: «1101» — это и «MT-1101» */
const byArticle = (key: string) => {
  const has = (col: Prisma.Sql) => (key.length < 4 ? Prisma.sql`${col} = ${key}` : startsWithKey(col, key));
  return any([has(ARTICLE('p."externalId"')), Prisma.sql`p.id IN (SELECT "productId" FROM product_variants WHERE ${has(ARTICLE('sku'))})`]);
};
const startsWithKey = (col: Prisma.Sql, key: string) => (/^\d+$/.test(key) ? Prisma.sql`${col} ~ ${`^[^0-9]*${key}`}` : Prisma.sql`starts_with(${col}, ${key})`);

const other = (w: Word) => {
  const name = Prisma.sql`translate(lower(name), 'ё', 'е')`;
  const named = [...w.texts.map((t) => matches(name, t, false)), ...w.colors.map((c) => startsWith(name, c.text))];
  return any([
    ...(named.length ? [Prisma.sql`p."brandId" IN (SELECT id FROM brands WHERE ${any(named)})`, Prisma.sql`p."categoryId" IN (SELECT id FROM categories WHERE ${any(named)})`] : []),
    ...(w.specialties.length ? [Prisma.sql`p.id IN (SELECT "productId" FROM product_specialties WHERE "specialtyId" = ANY(${w.specialties}::uuid[]))`] : []),
    ...(w.article ? [byArticle(w.article)] : []),
  ]);
};

/**
 * Один запрос на весь план. Одни и те же слова повторяются почти в каждом варианте строки, поэтому каждое проверяется
 * один раз (столбцы t и o), а варианты складываются уже из ответов; OFFSET 0 не даёт планировщику считать их заново.
 * rank: 0 — артикул модели целиком (его видно на странице товара), 1 — артикул размера; дальше — совпало в названии (2–3)
 * или только по бренду, категории, специальности и синониму (4–5); внутри — сначала тот самый цвет, потом близкий.
 */
export function searchSql(plan: SearchPlan): Prisma.Sql {
  const unique = [...new Map(plan.variants.flatMap((v) => v.words).map((w) => [JSON.stringify(w), w]))];
  const at = new Map(unique.map(([key], i) => [key, i]));
  const col = (prefix: string, w: Word) => Prisma.raw(`${prefix}${at.get(JSON.stringify(w))}`);
  const columns = unique.map(([, w]) => Prisma.sql`${titled(w)} AS ${col('t', w)}, ${other(w)} AS ${col('o', w)}`);
  const inTitle = plan.variants.filter((v) => v.own).map((v) => every(v.words.map((w) => col('t', w))));
  const asked = [...plan.exact, ...plan.near];
  const keys = plan.articles;
  const article = keys.length
    ? Prisma.sql`CASE WHEN ${ARTICLE('p."externalId"')} = ANY(${keys}) THEN 0 WHEN p.id IN (SELECT "productId" FROM product_variants WHERE ${ARTICLE('sku')} = ANY(${keys})) THEN 1 END`
    : Prisma.sql`NULL::int`;
  return Prisma.sql`
    SELECT id, "byColor", COALESCE(article, (CASE WHEN ${any(inTitle)} THEN 2 ELSE 4 END) + (CASE WHEN "exactColor" THEN 0 ELSE 1 END)) AS rank
    FROM (
      SELECT p.id, ${article} AS article, ${asked.length ? inColors(asked, true) : Prisma.sql`FALSE`} AS "byColor",
        ${plan.exact.length ? inColors(plan.exact, true) : Prisma.sql`FALSE`} AS "exactColor", ${Prisma.join(columns)}
      FROM (SELECT id, "brandId", "categoryId", "externalId", translate(lower(title), 'ё', 'е') AS title FROM products WHERE "moderationStatus" = 'published' OFFSET 0) p
      OFFSET 0
    ) q
    WHERE article IS NOT NULL OR ${any(plan.variants.map((v) => every(v.words.map((w) => Prisma.sql`(${col('t', w)} OR ${col('o', w)})`))))}
    ORDER BY rank, id
    LIMIT 2000`;
}
