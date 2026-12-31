import { normalizeHeight, normalizeVariant, type SizeOptions } from '@aesculap/shared';
import { PATH } from './parse';

/**
 * Значения поставщика → справочники площадки. Сначала то, что поставщик сопоставил сам, потом точное совпадение,
 * потом распространённые названия. Чего не узнали — показываем поставщику списком, а не угадываем.
 */
export const lower = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
/** Ключ соответствия: по нему значение ищется в supplier_mappings */
export const mappingKey = (s: string | null | undefined) => lower(s).slice(0, 200);
/** Вещи, у которых то же число — другой размер: «38» у обуви и у халата. Входит в ключ соответствия размера */
export type SizeOf = 'shoes' | 'accessory' | 'kids' | null;
export const sizeOf = (o: SizeOptions): SizeOf => (o.shoes ? 'shoes' : o.accessory ? 'accessory' : o.kids ? 'kids' : null);
export const sizeMappingKey = (raw: string | null | undefined, of: SizeOf) => (of ? `${of}:${mappingKey(raw)}` : mappingKey(raw));
export const sizeOfKey = (key: string): SizeOf => (/^(shoes|accessory|kids):/.exec(key)?.[1] as SizeOf) ?? null;

/** Граница слова: \b в JavaScript кириллицу за буквы не считает */
const words = (list: string) => new RegExp(`(?<![a-zа-я])(?:${list})`);

type Rule<T> = { to: T; re: RegExp };
const CATEGORY_RULES: Rule<string[]>[] = (
  [
    [['Кроксы', 'Обувь'], 'крокс|сабо|клог'],
    [['Обувь'], 'обув|туфл|кроссов|кед|тапоч|балетк|слипон|мокасин|сандал|ботин|полуботин'],
    [['Футболки', 'Топы'], 'футболк|лонгслив|поло(?![а-я])|водолазк'],
    [['Толстовки', 'Топы'], 'толстовк|худи|свитшот|кофт|кардиган|олимпийк|бомбер'],
    [['Жилеты', 'Топы'], 'жилет'],
    [['Юбки', 'Брюки'], 'юбк'],
    [['Платья / Сарафаны'], 'плать|сарафан'],
    [['Костюмы'], 'костюм(?!н)|скраб(?![\\s-]*(?:топ|руб|блуз|брюк|штан))|комплект мед|хирургичк'],
    [['Халаты'], 'халат'],
    [['Брюки'], 'брюк|штан|джоггер|лосин|легг?инс'],
    [['Топы'], '(?:скраб[\\s-]*)?(?:блуз|рубаш|рубах|топ(?![а-я])|топы|туник|куртк)'],
    [['Головные уборы', 'Аксессуары'], 'колпак|шапоч|шапк|чепч|бандан|косынк|головн|пилотк'],
    [['Аксессуары'], 'аксессуар|носк|гольф|чулк|фартук|бейдж|маск|сумк|косметич|ремен|ремеш|пояс(?![\\s-]*резин)|брелок|знач|стетоскоп|нарукавник|чехол'],
  ] as [string[], string][]
).map(([to, re]) => ({ to, re: words(re) }));

/** «Комплект (блуза + брюки)», «Топ и брюки «Флекс»» — это костюм, хотя слова «костюм» нет */
const [TOP, BOTTOM] = ['(?:блуз|рубаш(?!ечн)|рубах|топ(?![а-я]|[\\s-]+продаж)|туник|куртк|футболк)', '(?:брюк|штан|джоггер)'];
// «Топ «Флекс», брюки отдельно» — всё-таки топ; «Топ и брюки + шапочка в подарок» — костюм
const APART = '(?![^,()+]*(?:отдельно|не вход|в подарок))(?![а-я]*\\s*\\([^)]*(?:отдельно|не вход))';
const joined = (a: string, b: string) => `${a}[^+&,/]{0,40}?(?:[+&,/]|\\s(?:и|с|со)\\s)\\s*${b}${APART}`;
/** После предлога — подробность: «комбинезон с поясом», «тонометр в сумке». Но «набор для медсестры: халат» — халат */
const DETAIL = /(?<![а-я])(?:с|со|под|на|в|из|без|для|к)\s[^:.!;]*/g;
export const main = (text: string) => text.replace(DETAIL, ' ').trim();
const SET = words(`${joined(TOP, BOTTOM)}|${joined(BOTTOM, TOP)}`);

/** same — то же название в другом виде, like — похожий цвет: о такой замене поставщик должен знать */
const COLOR_RULES: { to: string[]; same: RegExp; like?: RegExp }[] = (
  [
    ['Тёмно-синий', 'т(?:емно)?[\\s.-]*син|navy|нэви|неви(?![а-я])', 'индиго|полноч|чернильн'],
    ['Васильковый', 'васильк', 'электрик|ультрамарин|royal|сапфир'],
    ['Синий', 'син(?:ий|яя|ее|ие|е)|blue(?![a-z])'],
    ['Голубой', 'голуб|light[\\s-]?blue', 'небесн|sky|ледян'],
    ['Бирюзовый', 'бирюз|turquoise', 'тиффани|аквамарин|морск\\S* волн|teal|лагун|аква(?![а-я])'],
    ['Мятный', 'мят|mint', 'ментол|фисташк'],
    ['Изумрудный', 'изумруд|emerald', 'бутылоч|малахит|т(?:емно)?[\\s.-]*зелен'],
    ['Шалфей', 'шалфе|sage', 'эвкалипт'],
    ['Оливковый', 'олив|olive', 'хаки|khaki|болотн'],
    ['Зелёный', 'зелен|green', 'салат|травян|лайм'],
    ['Молочный', 'молоч|milk', 'айвори|ivory|слонов|сливоч|сливк|крем|экрю|ванил|шампан|топлен'],
    ['Белый', 'бел(?:ый|ая|ое|ые|о(?!рус)|осн)|white'],
    ['Бежевый', 'беж|beige', 'песоч|капучино|латте|nude|нюд|кэмел'],
    ['Графит', 'графит|graphite', 'антрацит|т(?:емно)?[\\s.-]*сер|асфальт|маренго'],
    ['Серый', 'сер(?:ый|ая|ое|ые|о)|gr[ae]y', 'пепел|стальн|серебр|дымчат'],
    ['Чёрный', 'черн(?!ил|ичн|ик)|black'],
    ['Розовый', 'розов|pink', 'пудр|фукси|малин|пыльн\\S* роз'],
    ['Персиковый', 'персик|peach', 'абрикос|лосос'],
    ['Терракота', 'террак', 'кирпич|ржав'],
    ['Красный', 'красн(?!ода|ояр|огор)|red(?![a-z])', 'ал(?:ый|ая|ое|ые)(?![а-я])'],
    ['Бордовый', 'бордо|burgundy', 'марсал|вишн|винн|wine|бургунд'],
    ['Лаванда', 'лаванд|lavend', 'сирен|лилов'],
    ['Фиолетовый', 'фиолет|purple|violet', 'баклажан|слив(?!оч|к)|пурпур|черничн|черника'],
    ['Коричневый', 'коричн|brown', 'шоколад|кофе|мокко'],
    ['Оранжевый', 'оранж|orange', 'коралл'],
    ['Жёлтый', 'желт|yellow', 'горчич|лимон'],
  ] as [string, string, string?][]
).map(([to, same, like]) => ({ to: [to], same: words(same), like: like ? words(like) : undefined }));

/** Самое раннее вхождение: в «халат с брюками» и «белый с синей отделкой» главное слово стоит первым */
function first<T>(text: string, rules: { to: T; re: RegExp }[]): { to: T; at: number }[] {
  return rules
    .map((r) => ({ to: r.to, at: r.re.exec(text)?.index ?? -1 }))
    .filter((r) => r.at >= 0)
    .sort((a, b) => a.at - b.at);
}

export type Category = { id: string; name: string; slug: string; parentId: string | null; slot: string | null; weightG: number | null; lengthMm: number | null; widthMm: number | null; heightMm: number | null };
export type Named = { id: string; name: string };
export type Mapping = { kind: 'category' | 'color' | 'size' | 'height'; key: string; categoryId: string | null; colorId: string | null; value: string | null; skip: boolean };

/** note — чем найденное отличается от написанного поставщиком; пусто — это оно и есть */
export type Found = { id: string; note?: string } | { skip: true } | null;

export class Matcher {
  private readonly categories: Map<string, Category>;
  private readonly bySlug: Map<string, Category>;
  private readonly colors: Map<string, Named>;
  private readonly colorIds: Map<string, Named>;
  private readonly mappings: Map<string, Mapping>;
  private readonly cache = new Map<string, Found>();

  constructor(d: { categories: Category[]; colors: Named[]; mappings: Mapping[] }) {
    this.categories = new Map(d.categories.map((c) => [lower(c.name), c]));
    this.bySlug = new Map(d.categories.map((c) => [lower(c.slug), c]));
    this.colors = new Map(d.colors.map((c) => [lower(c.name), c]));
    this.colorIds = new Map(d.colors.map((c) => [c.id, c]));
    this.mappings = new Map(d.mappings.map((m) => [`${m.kind}:${m.key}`, m]));
  }

  private mapped(kind: Mapping['kind'], raw: string | undefined) {
    return this.mappings.get(`${kind}:${mappingKey(raw)}`);
  }
  private memo(key: string, find: () => Found): Found {
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;
    const found = find();
    this.cache.set(key, found);
    return found;
  }

  private rule(names: string[]) {
    return names.map((n) => this.categories.get(lower(n))).find(Boolean);
  }

  /** По пути категории, от последнего уровня к первому; если он ни о чём не говорит — по названию товара */
  category(raw: string | undefined, title: string): Found {
    // Соответствие — для строк, о которых спрашивали: в том же разделе есть и вещи, понятные по названию
    const m = this.mapped('category', raw);
    return this.guess(raw, title, m) ?? (!m ? null : m.skip ? { skip: true } : m.categoryId ? { id: m.categoryId } : null);
  }

  private guess(raw: string | undefined, title: string, mapped: Mapping | undefined): { id: string; note?: string } | null {
    const byTitle = () => {
      const full = lower(title);
      // Поставщик уже ответил, что это за раздел: спорить с ним может только сама вещь, а не её подробность
      const name = (mapped && main(full)) || full;
      // «Рубашка с коротким рукавом и брюки»: низ стоит после предлога, но комплект начался раньше
      const set = SET.exec(full);
      const whole = set && !(mapped && full.search(DETAIL) >= 0 && set.index > full.search(DETAIL));
      if ((whole || SET.test(name)) && !/халат/.test(full)) return this.rule(['Костюмы']);
      const t = first(name, CATEGORY_RULES.map((r) => ({ to: r.to, re: r.re })))[0];
      return t && this.rule(t.to);
    };
    const levels = (raw ?? '').split(PATH).map(lower).filter(Boolean).reverse();
    const near = (a: Category, b: Category) => a.id === b.id || a.parentId === b.id || b.parentId === a.id || (!!a.parentId && a.parentId === b.parentId);
    const named = (t: Category) => ({ id: t.id, note: `категорию «${raw || 'не указана'}» определили по названию товара: ${t.name}` });
    for (const [up, level] of levels.entries()) {
      const exact = this.categories.get(level) ?? this.bySlug.get(level);
      // Категория появилась на сайте уже после того, как поставщик решил этот раздел не загружать
      if (exact) return mapped?.skip ? null : { id: exact.id };
      // «Халаты > С поясом», «Аксессуары для обуви»: после предлога — подробность, а не вид одежды
      const text = main(level);
      const found = [...new Set(first(text, CATEGORY_RULES.map((r) => ({ to: r.to, re: r.re }))).map((r) => this.rule(r.to)).filter((c): c is Category => !!c))];
      if (!found.length) continue;
      const t = byTitle();
      if (found.length === 1 && !up && !/одежд|форм/.test(level)) {
        if (t) return near(t, found[0]) ? { id: found[0].id } : named(t);
        // «Халаты > Рубашечного кроя»: слово из подраздела похоже на другую вещь, а раздел написан точно
        const above = levels.slice(1).map((l) => this.categories.get(l) ?? this.bySlug.get(l)).find(Boolean);
        return above && !near(above, found[0]) ? { id: above.id, note: `категорию «${raw}» поняли как «${above.name}»` } : { id: found[0].id };
      }
      // «Костюмы и халаты», «Медицинская одежда и обувь > Женская» — раздел общий: решает название товара
      if (!t) return { id: found[0].id };
      return found.some((c) => c.id === t.id || c.id === t.parentId) ? { id: t.id } : named(t);
    }
    const t = byTitle();
    return t ? named(t) : null;
  }

  color(raw: string | undefined): Found {
    const m = this.mapped('color', raw);
    if (m?.colorId) return { id: m.colorId };
    const text = lower(raw);
    if (!text) return null;
    return this.memo(`color:${text}`, () => {
      const exact = this.colors.get(text) ?? this.colors.get(text.replace(/[\s.]+/g, '-'));
      if (exact) return { id: exact.id };
      const same = first(text, COLOR_RULES.map((r) => ({ to: r.to, re: r.same })));
      const like = first(text, COLOR_RULES.filter((r) => r.like).map((r) => ({ to: r.to, re: r.like! })));
      const useLike = like.length > 0 && (!same.length || like[0].at < same[0].at);
      const to = (useLike ? like : same)[0]?.to;
      const color = to && this.colors.get(lower(to[0]));
      if (!color) return null;
      return useLike ? { id: color.id, note: `цвет «${raw!.trim()}» показываем как «${color.name}»` } : { id: color.id };
    });
  }

  /** Цвет из названия товара — только однозначный, без похожих оттенков */
  colorIn(text: string): Named | null {
    const hit = first(lower(text), COLOR_RULES.map((r) => ({ to: r.to, re: r.same })))[0];
    return (hit && this.colors.get(lower(hit.to[0]))) ?? null;
  }
  colorName(id: string) {
    return this.colorIds.get(id)?.name ?? '';
  }

  size(rawSize: string | undefined, rawHeight: string | undefined, opts: SizeOptions) {
    const ms = this.mappings.get(`size:${sizeMappingKey(rawSize, sizeOf(opts))}`);
    const mh = this.mapped('height', rawHeight);
    const height = mh ? (mh.value ?? '') : (rawHeight ?? '');
    const written = [rawSize, height ? rawHeight : null].map((x) => x?.trim()).filter(Boolean).join(' / ').slice(0, 60) || null;
    if (!ms?.value) {
      const v = normalizeVariant(rawSize ?? '', height, opts);
      return mh && !('error' in v) ? { ...v, supplierSize: written } : v;
    }
    const heightRange = normalizeHeight(height);
    return heightRange === undefined ? { error: 'height' as const } : { size: ms.value, heightRange, supplierSize: written };
  }
}

const GENDERS: [RegExp, 'female' | 'male'][] = [
  [words('жен|для девуш|female|women|woman|ж(?![а-я])|w(?![a-z])'), 'female'],
  [words('муж|для мужч|male|men(?![a-z])|man(?![a-z])|м(?![а-я])|m(?![a-z])'), 'male'],
];

/** Пол: из своего поля, а если его нет — из категории и названия. undefined — написано что-то непонятное */
export function genderOf(raw: string | undefined, hints: string): 'female' | 'male' | 'unisex' | undefined {
  const find = (s: string) => {
    const hits = GENDERS.filter(([re]) => re.test(s)).map(([, g]) => g);
    return hits.length === 2 ? 'unisex' : hits[0];
  };
  const text = lower(raw);
  if (/унисекс|unisex/.test(text)) return 'unisex';
  if (text) return find(text);
  // В названии одиночные буквы — это размеры, а не пол
  const h = lower(hints).replace(/(?<![a-zа-я])[a-zа-я](?![a-zа-я])/g, ' ');
  return find(h) ?? 'unisex';
}
