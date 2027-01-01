import { describe, expect, it } from 'vitest';
import { slugify } from '../src/common/slug';
import { genderOf, mappingKey, Matcher, type Category, type Mapping } from '../src/import/match';
import { PATH, decodeText, feedDate, parseCsv, parseFile, parseYml } from '../src/import/parse';
import { brandFrom, summarize, toNumber, validateRows, type Dictionaries, toPrice, toStock } from '../src/import/validate';
import { CATEGORIES, COLORS, SPECIALTIES } from '../prisma/dictionaries';
import { excelCsv, oneCFeed, shopFeed, win1251 } from './feeds';

const none = { weightG: null, lengthMm: null, widthMm: null, heightMm: null };
const categories: Category[] = CATEGORIES.flatMap((c) => [
  { id: c.name, name: c.name, slug: slugify(c.name), parentId: null, slot: c.slot, ...none },
  ...(c.children ?? []).map((n) => ({ id: n.name, name: n.name, slug: slugify(n.name), parentId: c.name, slot: n.slot, ...none })),
]);
const colors = COLORS.map(([name]) => ({ id: name, name }));
const dict = (extra: Partial<Dictionaries> = {}): Dictionaries => ({
  categories, colors, specialties: Object.values(SPECIALTIES).flat().map((name) => ({ id: name, name })), brands: [], mappings: [], supplierName: 'ООО «Медлайн»', ...extra,
});
const map = (m: Partial<Mapping> & Pick<Mapping, 'kind' | 'key'>): Mapping => ({ categoryId: null, colorId: null, value: null, skip: false, ...m });

describe('сопоставление с справочниками', () => {
  it.each([
    ['магазин на платформе', 'yml', shopFeed],
    ['1С в windows-1251', 'yml', oneCFeed],
    ['прайс из Excel', 'csv', excelCsv],
  ] as const)('%s: не меньше 95%% строк проходят без ошибок', async (_, kind, make) => {
    const { rows } = await parseFile(kind, make());
    const v = validateRows(rows, dict());
    const errors = v.summary.filter((s) => s.level === 'error').map((s) => `${s.count}× ${s.message}`);
    expect(rows.length).toBeGreaterThan(50);
    expect(1 - v.errorRows / rows.length, errors.join('\n')).toBeGreaterThanOrEqual(0.95);
    // Без ошибок — ещё не значит правильно: всё в своих категориях и с размерами из справочника
    for (const g of v.payload.groups) for (const x of g.variants) expect(x.size, `${g.title} ${x.supplierSize}`).toMatch(/^(XXS|XS|S|M|L|XL|XXL|XXXL|[4-8]XL|единый|\d{2})(–(XS|S|M|L|XL|XXL|XXXL|[4-8]XL|\d{2}))?$/);
  });

  it('вещи попадают в нужные категории, цвета и размеры', async () => {
    const shop = validateRows((await parseFile('yml', shopFeed())).rows, dict()).payload.groups;
    expect(Object.fromEntries(shop.map((g) => [g.title, g.categoryId]))).toEqual({
      'Костюм медицинский женский «Лайт»': 'Костюмы', 'Костюм хирургический «Доктор»': 'Костюмы', 'Халат «Классика»': 'Халаты', 'Блуза «Прима»': 'Топы',
      'Брюки «Комфорт» на резинке': 'Брюки', 'Сабо «Воздух»': 'Кроксы', 'Шапочка хирурга': 'Головные уборы', 'Скраб-топ «Флекс» со скидкой': 'Топы',
    });
    expect([...new Set(shop[0].variants.map((x) => x.colorId))]).toEqual(['Тёмно-синий', 'Розовый', 'Мятный', 'Чёрный']);
    expect(shop[1].variants[0]).toMatchObject({ size: 'M–L', heightRange: '170–176', supplierSize: '46-48 / 170-176', colorId: 'Тёмно-синий' });
    expect(shop[5].variants[0]).toMatchObject({ size: '36', heightRange: null, supplierSize: null, packDefault: { weightG: 900 } });
    expect(shop[6]).toMatchObject({ brand: 'Медлайн' });
    // «Рост модели» и «Размер на модели» — не про вещь
    expect(shop[3].variants[0]).toMatchObject({ size: 'XS', heightRange: null });

    const oneC = validateRows((await parseFile('yml', oneCFeed())).rows, dict()).payload.groups;
    expect(oneC.map((g) => [g.title, g.categoryId, g.gender])).toEqual([
      ['Костюм мед. жен. Элегия', 'Костюмы', 'female'], ['Халат муж. Практик', 'Халаты', 'male'], ['Туфли мед. Анатомия', 'Обувь', 'unisex'], ['Фартук процедурный', 'Аксессуары', 'unisex'],
    ]);
    expect(oneC[0].variants[0]).toMatchObject({ size: 'S', heightRange: '158–164', colorId: 'Синий', stock: 0 });
    expect(oneC[1].variants[0]).toMatchObject({ size: 'L–XL', heightRange: '170–176', colorId: 'Белый' });
    expect(oneC[0].variants.at(-1)!.stock).toBe(3);

    const excel = validateRows((await parseFile('csv', excelCsv())).rows, dict()).payload.groups;
    expect(excel.map((g) => [g.title, g.categoryId])).toEqual([
      ['Костюм хирурга универсальный', 'Костюмы'], ['Халат медицинский на кнопках', 'Халаты'], ['Брюки медицинские прямые', 'Брюки'], ['Колпак медицинский', 'Головные уборы'], ['Жилет утеплённый для скорой помощи', 'Жилеты'],
    ]);
    expect(excel[0].variants[0]).toMatchObject({ size: 'S–M', heightRange: '170–176', price: 1490, stock: 1, pack: { weightG: 450 } });
    expect(excel[1].variants[1]).toMatchObject({ size: 'S', heightRange: '170–176', supplierSize: '44 / рост 170' });
    expect(excel[1].photos).toEqual(['https://example.ru/ХМ-2-1.jpg', 'https://example.ru/ХМ-2-2.jpg']);
  });

  it('чего не узнали — списком со счётчиками, и соответствие поставщика это исправляет', () => {
    const base = { external_id: 'A', title: 'Модель 7', brand: 'Б', size: 'L', color: 'Белый', price: '100', stock: '1', weight_g: '500', length_mm: '300', width_mm: '200', height_mm: '50' };
    const rows = [
      { ...base, __row: 2, sku: '1', category: 'Для клиник' },
      { ...base, __row: 3, sku: '2', category: 'Для клиник', color: 'леопард' },
      { ...base, __row: 4, sku: '3', category: 'Халаты', color: 'Леопард ' },
      { ...base, __row: 5, sku: '4', category: 'Халаты', size: 'пятый' },
      { ...base, __row: 6, sku: '5', category: 'Халаты', height_range: 'высокий' },
      { ...base, __row: 7, sku: '6', category: 'Сувениры', title: 'Кружка' },
    ];
    const v = validateRows(rows, dict());
    expect(v.errorRows).toBe(6);
    expect(v.unknown.map((u) => [u.kind, u.key, u.count])).toEqual([['category', 'для клиник', 2], ['color', 'леопард', 2], ['size', 'пятый', 1], ['height', 'высокий', 1], ['category', 'сувениры', 1]]);
    // SKU строк с ошибками — тоже «есть в фиде», и остаток из них известен
    expect(v.payload.present).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(v.payload.stocks).toHaveLength(6);

    const fixed = validateRows(rows, dict({
      mappings: [
        map({ kind: 'category', key: 'для клиник', categoryId: 'Костюмы' }), map({ kind: 'category', key: 'сувениры', skip: true }), map({ kind: 'color', key: 'леопард', colorId: 'Бежевый' }),
        map({ kind: 'size', key: 'пятый', value: 'XL' }), map({ kind: 'height', key: 'высокий', value: '182–188' }),
      ],
    }));
    expect([fixed.errorRows, fixed.skipped, fixed.unknown.length]).toEqual([0, 1, 0]);
    const all = fixed.payload.groups[0].variants;
    expect(all.find((x) => x.sku === '4')).toMatchObject({ size: 'XL', supplierSize: 'пятый' });
    expect(all.find((x) => x.sku === '5')).toMatchObject({ heightRange: '182–188', supplierSize: 'L / высокий' });
    expect(fixed.payload.present).not.toContain('6');
  });

  it('соответствие поставщика — для строк, о которых спрашивали: понятные вещи из того же раздела оно не трогает', () => {
    const base = { __row: 2, external_id: 'A', brand: 'Б', size: 'L', color: 'Белый', price: '100', stock: '1', weight_g: '500', length_mm: '300', width_mm: '200', height_mm: '50' };
    const rows = [
      { ...base, sku: '1', title: 'Подарочный сертификат', category: 'Одежда' },
      { ...base, __row: 3, external_id: 'B', sku: '2', title: 'Костюм «Анна»', category: 'Одежда' },
      { ...base, __row: 4, external_id: 'C', sku: '3', title: 'Халат «Вера» розовый', category: 'Халаты', color: '' },
      { ...base, __row: 5, external_id: 'D', sku: '4', title: 'Халат «Вера»', category: 'Халаты', color: '' },
      { ...base, __row: 6, external_id: 'E', sku: '5', title: 'Халат «Оливия», пр-во Краснодар', category: 'Халаты', color: '' },
    ];
    const v = validateRows(rows, dict({ mappings: [map({ kind: 'category', key: 'одежда', skip: true }), map({ kind: 'color', key: '', colorId: 'Белый' })] }));
    expect([v.skipped, v.errorRows]).toEqual([1, 0]);
    expect(v.payload.groups.map((g) => [g.title, g.categoryId, g.variants[0].colorId])).toEqual([['Костюм «Анна»', 'Костюмы', 'Белый'], ['Халат «Вера» розовый', 'Халаты', 'Розовый'], ['Халат «Вера»', 'Халаты', 'Белый'], ['Халат «Оливия», пр-во Краснодар', 'Халаты', 'Белый']]);
    const white = ['Халат «Вера» с бордовым кантом', 'Халат, отделка бирюзовая', 'Халат “Оливия”', 'Халат на чёрных кнопках', 'Халат «Вера» (розовая отделка)'];
    expect(validateRows(white.map((title, i) => ({ ...rows[3], external_id: `W${i}`, sku: `W${i}`, title })), dict({ mappings: [map({ kind: 'color', key: '', colorId: 'Белый' })] })).payload.groups.map((g) => g.variants[0].colorId)).toEqual(Array(5).fill('Белый'));
    // Поставщик о цвете ещё не ответил — имя модели лучше, чем ничего, и об этом есть замечание
    const unanswered = validateRows(rows.slice(4), dict());
    expect([unanswered.payload.groups[0].variants[0].colorId, unanswered.issues.map((i) => i.message)]).toEqual(['Оливковый', ['цвет не указан, взяли из названия: Оливковый']]);
  });

  it('спорить с ответом поставщика может сама вещь, а не её подробность: «с поясом», «в сумке»', () => {
    const m = new Matcher(dict({
      categories: [...categories, { id: 'Перчатки', name: 'Перчатки', slug: 'perchatki', parentId: null, slot: null, ...none }],
      mappings: [map({ kind: 'category', key: 'комбинезоны', categoryId: 'Костюмы' }), map({ kind: 'category', key: 'шорты', categoryId: 'Брюки' }), map({ kind: 'category', key: 'комплекты', categoryId: 'Костюмы' }), ...['тонометры', 'услуги', 'перчатки', 'ткани', 'новинки'].map((key) => map({ kind: 'category', key, skip: true }))],
    }));
    const of = (raw: string, title: string) => { const f = m.category(raw, title); return f && ('id' in f ? f.id : 'пропуск'); };
    expect(['Комбинезон медицинский', 'Комбинезон медицинский с поясом', 'Комбинезон с рубашечным воротником'].map((t) => of('Комбинезоны', t))).toEqual(Array(3).fill('Костюмы'));
    expect([of('Шорты', 'Шорты на поясе'), of('Комбинезоны', 'Халат «Анна»')]).toEqual(['Брюки', 'Халаты']);
    expect([of('Тонометры', 'Тонометр Omron в сумке'), of('Тонометры', 'Тонометр со стетоскопом'), of('Услуги', 'Вышивка на халате'), of('Ткани', 'Ткань костюмная ТиСи'), of('Перчатки', 'Перчатки нитриловые')]).toEqual(Array(5).fill('пропуск'));
    // Комплект начался до предлога; вещь названа после двоеточия
    expect(['Комплект женский «Лотос»', 'Рубашка с коротким рукавом и брюки «Хирург»', 'Топ с брюками «Флекс»', 'Блуза на молнии + брюки'].map((t) => of('Комплекты', t))).toEqual(Array(4).fill('Костюмы'));
    expect(['Набор для медсестры: халат и шапочка', 'Новинка в продаже! Халат «Анна»', 'Форма для медсестры: платье и чепчик', 'Подарочный сертификат', 'Ткань для рубашек и брюк'].map((t) => of('Новинки', t))).toEqual(['Халаты', 'Халаты', 'Платья / Сарафаны', 'пропуск', 'пропуск']);
  });

  it('категория: последний уровень, родитель, название товара; сомнение решает название', () => {
    const m = new Matcher(dict());
    const id = (path: string[], title = 'Модель') => {
      const f = m.category(path.join(PATH), title);
      return f && 'id' in f ? f.id : null;
    };
    expect(id(['Одежда', 'Халаты', 'Женские'])).toBe('Халаты');
    expect(id(['Костюмы и халаты'], 'Халат «Доктор»')).toBe('Халаты');
    expect(id(['Костюмы и халаты'])).toBe('Костюмы');
    expect(id(['Спецодежда'], 'Платье медицинское')).toBe('Платья / Сарафаны');
    expect(id(['платья / сарафаны'])).toBe('Платья / Сарафаны');
    expect(id(['Аксессуары к костюмам'], 'Ремень тканевый')).toBe('Аксессуары');
    expect(id(['Подставки'], 'Стоп-крокодил')).toBeNull();
    expect(id(['Топографические карты'])).toBeNull();
    // Общий раздел магазина ничего не решает: спрашиваем название
    expect(id(['Медицинская одежда и обувь', 'Женская одежда'], 'Костюм медицинский женский')).toBe('Костюмы');
    expect(id(['Одежда, обувь и аксессуары', 'Спецодежда'], 'Халат')).toBe('Халаты');
    expect(id(['Одежда и обувь'], 'Сабо «Комфорт»')).toBe('Кроксы');
    expect(id(['Медицинская обувь', 'Женская'], 'Модель 7')).toBe('Обувь');
    // Слово последнего уровня похоже на другую вещь — решают раздел и название
    expect(id(['Халаты', 'Рубашечного кроя'])).toBe('Халаты');
    expect(id(['Халаты', 'С поясом'])).toBe('Халаты');
    expect(id(['Халаты', 'С брюками в комплекте'], 'Халат «Доктор»')).toBe('Халаты');
    expect(id(['Костюмы', 'Брюки'], 'Брюки «Анна»')).toBe('Брюки');
    expect(id(['Медицинская форма'], 'Халат «Доктор»')).toBe('Халаты');
    // Верх и низ вместе — костюм, хотя этого слова нет
    expect(['Комплект (блуза + брюки)', 'Топ и брюки «Флекс»', 'Брюки «Лайт», рубашка', 'Туника/штаны', 'Куртка & джоггеры'].map((t) => id(['Новинки'], t))).toEqual(Array(5).fill('Костюмы'));
    // …даже если это слово есть и раздел называется иначе, чем у нас
    expect(['Топ и брюки, костюм медицинский женский «Флекс»', 'Комплект: блуза + брюки (костюм «Анна»)', 'Комплект топ с брюками', 'Топ и брюки, шапочка в подарок', 'Комплект (блуза + брюки) «Лотос» + шапочка в подарок', 'Топ и брюки «Флекс» + колпак в подарок'].map((t) => id(['Медицинские костюмы'], t))).toEqual(Array(6).fill('Костюмы'));
    // …а здесь вторая вещь только упомянута
    expect([id(['Медицинские брюки'], 'Брюки «Комфорт», топ продаж'), id(['Женские брюки'], 'Брюки медицинские, рубашечная ткань'), id(['Медицинские топы'], 'Топ «Флекс», брюки отдельно'), id(['Женские топы'], 'Топ «Флекс», брюки (продаются отдельно)'), id(['Мужские рубашки'], 'Рубашка хирурга, брюки в комплект не входят')]).toEqual(['Брюки', 'Брюки', 'Топы', 'Топы', 'Топы']);
    expect([id(['Новинки'], 'Халат + брюки'), id(['Новинки'], 'Брюки «Топаз»'), id(['Новинки'], 'Легинсы'), id(['Новинки'], 'Леггинсы')]).toEqual(['Халаты', 'Брюки', 'Брюки', 'Брюки']);
    expect(m.category('Новинки', 'Халат «Доктор»')).toMatchObject({ note: expect.stringMatching(/по названию товара: Халаты/) });
  });

  it('цвет: похожий оттенок — с предупреждением, непонятный — вопрос поставщику', () => {
    const m = new Matcher(dict());
    const id = (s: string) => (m.color(s) as { id: string } | null)?.id ?? null;
    const note = (s: string) => (m.color(s) as { note?: string } | null)?.note;
    expect(['Тёмно синий', 'т.синий', 'темно-синий', 'синяя', 'Белый с синим кантом', 'светло-серый', 'Темно-зелёный', 'серо-голубой', 'BLACK'].map(id)).toEqual(['Тёмно-синий', 'Тёмно-синий', 'Тёмно-синий', 'Синий', 'Белый', 'Серый', 'Изумрудный', 'Серый', 'Чёрный']);
    expect(['белые', 'синие', 'серые', 'алые'].map(id)).toEqual(['Белый', 'Синий', 'Серый', id('алый')]);
    expect(id('алый')).not.toBeNull();
    expect([note('Белый'), note('синяя'), note('индиго')]).toEqual([undefined, undefined, 'цвет «индиго» показываем как «Тёмно-синий»']);
    expect(['Чернильный', 'Черничный', 'Сливочный', 'Сливовый', 'чёрная'].map(id)).toEqual(['Тёмно-синий', 'Фиолетовый', 'Молочный', 'Фиолетовый', 'Чёрный']);
    expect(['леопард', 'принт', '', 'credo', 'цвет 12'].map(id)).toEqual([null, null, null, null, null]);
    expect(new Matcher(dict({ colors: colors.filter((c) => c.name !== 'Чёрный') })).color('черный')).toBeNull();
  });

  it('пол, числа, дата фида, бренд', () => {
    expect(['Женский', 'ж', 'для мужчин', 'Женский, Мужской', 'унисекс', 'male', 'female', 'детский'].map((g) => genderOf(g, ''))).toEqual(['female', 'female', 'male', 'unisex', 'unisex', 'male', 'female', undefined]);
    expect([genderOf('', 'Халаты женские'), genderOf('', 'Халат M'), genderOf('', 'Менажница')]).toEqual(['female', 'unisex', 'unisex']);
    expect(['4 590,00 руб.', '1,234.50', '1.234,50', '12 шт.', '0,6', 'по запросу', '-3', '12,000'].map(toNumber)).toEqual([4590, 1234.5, 1234.5, 12, 0.6, NaN, -3, 12]);
    // Тысячи через запятую или точку — не копейки
    expect(['4,590 ₽', '12.900 руб.', '1,234,567', '4590.5', '4 590,00', '4590', '455.1750', '0.590', 'договорная'].map(toPrice)).toEqual([4590, 12900, 1234567, 4590.5, 4590, 4590, 455.175, 0.59, NaN]);
    expect(['12', '-1', 'не в наличии', 'недостаточно', 'нет', 'распродано', 'снято с производства', 'not in stock', 'под заказ', '-'].map((x) => toStock(x)?.value)).toEqual([12, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(['<10', 'менее 5', '10+', '>20', 'в наличии', 'немного', 'есть'].map((x) => toStock(x)?.value)).toEqual([1, 1, 10, 20, 1, 1, 1]);
    expect([toStock('<10')?.note, toStock('12.5'), toStock('??')]).toEqual(['точный остаток не указан («<10»), поставили 1', null, null]);
    const now = new Date('2026-12-30T12:00:00Z');
    expect([feedDate('2026-12-30 14:05', now), feedDate('2026-12-30T14:05:10+07:00', now), feedDate('2026-12-30T10:00:00Z', now)].map((d) => d?.toISOString())).toEqual(['2026-12-30T11:05:00.000Z', '2026-12-30T07:05:10.000Z', '2026-12-30T10:00:00.000Z']);
    expect([feedDate('', now), feedDate('30.12.2026', now), feedDate('2027-01-01 00:00', now), feedDate('2026-13-45 10:00', now)]).toEqual([undefined, undefined, undefined, undefined]);
    expect([brandFrom('ООО «МедТекс»'), brandFrom('ИП Кузнецова А. В.'), brandFrom('Аорта')]).toEqual(['МедТекс', 'Кузнецова А. В.', 'Аорта']);
  });

  it('кодировка: UTF-8, windows-1251, UTF-16; подпись внутри файла не важнее самих байтов', () => {
    const text = 'Халат «Доктор» — ёлочка, 3 990 ₽';
    expect(decodeText(Buffer.from(text))).toBe(text);
    expect(decodeText(Buffer.from(`\ufeff${text}`))).toBe(text);
    expect(decodeText(win1251('Халат «Доктор» № 5'))).toBe('Халат «Доктор» № 5');
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))).toBe(text);
    expect(decodeText(Buffer.from(`<?xml version="1.0" encoding="windows-1251"?><a>${text}</a>`))).toContain(text);
    // Один битый байт не превращает весь файл в кракозябры
    expect(decodeText(Buffer.concat([Buffer.from(text.repeat(5)), Buffer.from([0xd0])]))).toContain(text);
    const tabs = win1251(['Артикул модели\tНазвание\tКатегория\tSKU\tРазмер\tЦвет\tЦена, ₽\tОстаток, шт'.replace(', ₽', ''), 'A\tХалат, белый; новый\tХалаты\tA-1\t48\tБелый\t100\t2'].join('\r\n'));
    expect(parseCsv(tabs)[0]).toMatchObject({ title: 'Халат, белый; новый', sku: 'A-1' });
  });

  it('фид: отрицательные остатки складов — ноль, пол из скобок названия, цена с тремя знаками — копейки', () => {
    const offer = (body: string, id: string) => `<offer id="${id}"><categoryId>1</categoryId><vendor>Б</vendor>${body}</offer>`;
    const { rows } = parseYml(`<yml_catalog><shop><categories><category id="1">Костюмы</category></categories><offers>${[
      offer('<name>Костюм мед. (жен., синий, 48)</name><price>455.175</price><outlets><outlet id="1" instock="-1"/></outlets>', 'a'),
      offer('<name>Костюм (синий, 50)</name><price>3000</price><outlets><outlet id="1" instock="-1"/><outlet id="2" instock="4"/></outlets>', 'b'),
      offer('<name>Костюм (синий, 52)</name><price>3000</price><outlets><outlet id="1"/></outlets>', 'c'),
    ].join('')}</offers></shop></yml_catalog>`);
    const v = validateRows(rows, dict());
    expect(v.payload.groups.map((g) => [g.gender, g.variants[0].stock, g.variants[0].price])).toEqual([['female', 0, 455.175], ['unisex', 3, 3000], ['unisex', 1, 3000]]);
  });

  it('две вещи модели, одинаковые на витрине, — замечание', () => {
    const base = { external_id: 'A', title: 'Халат', brand: 'Б', category: 'Халаты', color: 'Белый', price: '100', stock: '1' };
    const v = validateRows([{ ...base, __row: 2, sku: '1', size: 'L' }, { ...base, __row: 3, sku: '2', size: '48' }, { ...base, __row: 4, sku: '3', size: '48', height_range: '182' }, { ...base, __row: 5, sku: '4', size: '48', height_range: '188' }], dict());
    expect(v.issues.filter((i) => /такие же/.test(i.message)).map((i) => i.row)).toEqual([3]);
  });

  it('длинные значения обрезаются, не оставляя половину эмодзи: её не принимает база, и файл не загрузился бы', () => {
    const long = (n: number) => `${'а'.repeat(n - 1)}🩺${'б'.repeat(20)}`;
    const base = { __row: 2, external_id: 'A', title: long(150), brand: long(60), category: 'Халаты', color: 'Белый', size: 'L', sku: '1', price: '100', stock: '1', fabric: long(200), treatment: long(200), washing: long(200), description: long(20_000) };
    const v = validateRows([base, { ...base, __row: 3, external_id: 'Б', sku: '2', title: long(200), size: long(60), color: long(200), height_range: long(200) }, { ...base, __row: 4, external_id: 'В', sku: '3', category: 'Аксессуары', size: long(16) }, { ...base, __row: 5, external_id: 'Г', sku: '4', category: long(200), title: long(300) }], dict());
    expect(v.payload.groups[0]).toMatchObject({ title: 'а'.repeat(149), brand: 'а'.repeat(59), fabric: 'а'.repeat(199) });
    // Половина эмодзи в JSON выглядит как \ud83e
    expect(JSON.stringify(v).match(/.{20}\\ud[89a-f]../g)).toBeNull();
    expect(new Matcher(dict({ mappings: [map({ kind: 'size', key: long(60), value: 'L' })] })).size(long(60), '', { shoes: false })).toMatchObject({ size: 'L', supplierSize: 'а'.repeat(59) });
    expect(mappingKey(long(200))).toBe('а'.repeat(199));
    const { rows } = parseYml(`<yml_catalog><shop><offers><offer id="1"><name>Халат</name><price>1</price><description>${long(20_000)}</description></offer></offers></shop></yml_catalog>`);
    expect(rows[0].description).toBe('а'.repeat(19_999));
  });

  it('мусор в ячейках не останавливает сервер', () => {
    const junk = ['РОСТ'.repeat(30_000), '1' + '.'.repeat(200_000) + '1', `Халат${' '.repeat(200_000)}(`, ','.repeat(200_000), '1' + '-'.repeat(200_000)];
    const t = performance.now();
    const rows = junk.map((x, i) => ({ __row: i, external_id: x, title: x, brand: x, category: x, gender: x, size: x, height_range: x, color: x, sku: `${i}`, price: x, old_price: x, stock: x, photos: x, specialties: x, weight_g: x }));
    expect(validateRows(rows, dict()).errorRows).toBe(5);
    expect(performance.now() - t).toBeLessThan(500);
  });

  it('10 000 строк проверяются быстрее секунды: сайт в это время ждёт', () => {
    const rows = Array.from({ length: 10_000 }, (_, i) => ({ __row: i, external_id: `M-${i >> 3}`, title: `Костюм медицинский «Модель ${i >> 3}», женский`, brand: 'Б', category: ['Одежда', 'Медицинские костюмы', 'Женские'].join(PATH), size: ['44', '46', '48', '50', '52', '54', '56', '58'][i % 8], height_range: '170-176', color: ['Белый', 'индиго', 'леопард'][i % 3], sku: `S-${i}`, price: '4 590,00', stock: '5', photos: 'https://a.ru/1.jpg|https://a.ru/2.jpg' }));
    const t = performance.now();
    validateRows(rows, dict());
    expect(performance.now() - t).toBeLessThan(1000);
  });

  it('одинаковые ошибки складываются в одну строку', () => {
    const issue = (row: number, level: 'error' | 'warning', message: string) => ({ row, field: 'color', message, level });
    expect(summarize([issue(1, 'warning', 'б'), issue(2, 'error', 'а'), ...Array.from({ length: 9 }, (_, i) => issue(i + 3, 'error', 'в'))])).toEqual([
      { level: 'error', field: 'color', message: 'в', count: 9, rows: [3, 4, 5, 6, 7] }, { level: 'error', field: 'color', message: 'а', count: 1, rows: [2] }, { level: 'warning', field: 'color', message: 'б', count: 1, rows: [1] },
    ]);
  });
});
