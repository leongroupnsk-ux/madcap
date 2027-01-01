import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COLORS, SPECIALTIES } from '../prisma/dictionaries';
import { PrismaService } from '../src/common/prisma.service';
import { Matcher } from '../src/import/match';
import { COLOR_WORDS, articleKey, articleText, colorFixes, colorsOf, expandSynonyms, joinShades, misprints, rootOf, sizesOfWord, specialtiesOf, stem, wordForms } from '../src/storefront/search-text';
import { agent, bootApp, makeSupplier, makeUser, resetDb } from './helpers';

const colors = COLORS.map(([name]) => ({ id: name, name }));
const specialties = Object.values(SPECIALTIES).flat().map((name) => ({ id: name, name }));

describe('слова запроса: цвета, специальности, артикулы', () => {
  const exact = (w: string) => colorsOf(w, colors)?.exact ?? null;
  const near = (w: string) => colorsOf(w, colors)?.near.sort() ?? null;

  it('формы слова: прилагательные, существительные, слова без окончаний', () => {
    for (const w of ['белый', 'белая', 'белое', 'белые', 'белого', 'белых', 'белую', 'белом']) expect(wordForms('Белый'), w).toContain(w);
    for (const w of ['синие', 'синяя', 'синего', 'синих', 'синюю']) expect(wordForms('Синий'), w).toContain(w);
    for (const w of ['хирурга', 'хирургу', 'хирургов', 'хирурги']) expect(wordForms('Хирург'), w).toContain(w);
    for (const w of ['медсестры', 'медсестре', 'медсестер', 'медсестрой']) expect(wordForms('медсестра'), w).toContain(w);
    for (const w of ['преподавателя', 'преподавателей']) expect(wordForms('преподаватель'), w).toContain(w);
    expect(wordForms('хаки')).toEqual(['хаки']);
  });

  it('цвет: склонения, ё, оттенки после точного, прозвища, слитно и через пробел', () => {
    for (const w of ['белый', 'белая', 'белого', 'белых']) expect(exact(w), w).toEqual(['Белый']);
    expect(exact('синие')).toEqual(['Синий']);
    expect(near('синие')).toEqual(['Васильковый', 'Тёмно-синий']);
    expect(near('зеленый')).toEqual(['Изумрудный', 'Мятный', 'Оливковый', 'Шалфей']);
    expect(near('красная')).toEqual(['Бордовый', 'Терракота']);
    for (const w of ['темно-синий', 'темно-синего', 'темносиние']) expect([exact(w), near(w)], w).toEqual([['Тёмно-синий'], []]);
    expect(exact('черные')).toEqual(['Чёрный']);
    expect(exact('графитовый')).toEqual(['Графит']);
    expect(exact('хаки')).toEqual(['Оливковый']);
    expect(exact('сиреневого')).toEqual(['Лаванда']);
    // Такого оттенка в справочнике нет — показываем близкие
    expect([exact('темно-голубой'), near('темно-голубой')]).toEqual([[], ['Голубой']]);
    // Недописанное слово: подсказки идут по мере набора
    expect(exact('сини')).toEqual(['Синий']);
    expect(joinShades('темно синие брюки', colors)).toBe('темно-синие брюки');
    expect(joinShades('костюм темносиний', colors)).toBe('костюм темно-синий');
    expect(joinShades('светло и просто', colors)).toBe('светло и просто');
  });

  it('цвет — не то слово: «бельё», «серия», «красивый» и незнакомые слова', () => {
    for (const w of ['белье', 'белья', 'бельем', 'серия', 'серии', 'серий', 'синтетика', 'красивый', 'чернила', 'бел', 'сер', 'розетка']) expect(colorsOf(w, colors), w).toBeNull();
    expect(colorFixes('белй', colors)).toEqual(['белый']);
    expect(colorFixes('чорные', colors)).toEqual(['черные']);
    for (const w of ['белье', 'серия', 'красивый', 'красивая', 'без', 'роза', 'малый']) expect(colorFixes(w, colors), w).toEqual([]);
  });

  it('цвет, добавленный в справочник позже, ищется по своему названию', () => {
    const more = [...colors, { id: 'Фуксия', name: 'Фуксия' }, { id: 'Светло-серый', name: 'Светло-серый' }, { id: 'Пыльная роза', name: 'Пыльная роза' }, { id: 'Сиреневый', name: 'Сиреневый' }];
    // Своё название важнее прозвища: до этого «фуксия» вела к розовому, а «сиреневый» — к лаванде
    expect(colorsOf('фуксии', more)?.exact).toEqual(['Фуксия']);
    expect(colorsOf('сиреневая', more)?.exact).toEqual(['Сиреневый']);
    expect(colorsOf('серый', more)).toMatchObject({ exact: ['Серый'], near: ['Графит', 'Светло-серый'] });
    expect(colorsOf('роза', more)).toMatchObject({ exact: [], near: ['Пыльная роза'] });
  });

  it('слова цвета понимаются так же, как при импорте товаров', () => {
    const m = new Matcher({ categories: [], colors, mappings: [] });
    for (const [name, { also = [], shades = [] }] of Object.entries(COLOR_WORDS)) {
      for (const n of [name, ...shades]) expect(colors.map((c) => c.name), n).toContain(n);
      for (const word of also) expect(m.color(word), word).toMatchObject({ id: name });
    }
  });

  it('специальность: склонения и составные названия; прилагательное само по себе — не специальность', () => {
    const of = (q: string) => specialtiesOf(q.split(' ')[0], q.split(' '), specialties).sort();
    expect(of('хирурга')).toEqual(['Стоматолог-хирург', 'Хирург']);
    expect(of('стоматологов')).toEqual(['Стоматолог-терапевт', 'Стоматолог-хирург']);
    expect(of('медсестры')).toEqual(['Детская медсестра', 'Медсестра', 'Операционная медсестра', 'Старшая медсестра']);
    expect(of('операционной медсестры')).toEqual(['Операционная медсестра']);
    expect(of('стомат')).toEqual(['Стоматолог-терапевт', 'Стоматолог-хирург']);
    for (const q of ['детский халат', 'детская', 'главный', 'хирургический костюм', 'терапия']) expect(of(q), q).toEqual([]);
  });

  it('артикул: с разделителями и без; обычное слово и короткое число — не артикул', () => {
    expect(['mt-1101', 'mt 1101', 'mt_1101', 'mt/1101', 'mt1101'].map(articleKey)).toEqual(Array(5).fill('mt1101'));
    expect(articleKey('uni-top-m')).toBe('unitopm');
    for (const w of ['халат', 'темно-синий', 'm', '42', 'top']) expect(articleKey(w), w).toBeNull();
    for (const w of ['mt-1101,', '№mt-1101', '#mt-1101', 'mt-1101;', 'mt-1101:']) expect(articleKey(w), w).toBe('mt1101');
  });

  it('приставка артикула отбрасывается, а слова, которые на неё похожи, — нет', () => {
    for (const q of ['арт. mt-1101', 'арт mt-1101', 'арт.mt-1101', 'артикул mt-1101', 'артикул: mt-1101', 'артикул № mt-1101', '№mt-1101', '# mt-1101']) expect(articleText(q), q).toBe('mt-1101');
    expect(articleText('костюм арт. 1101')).toBe('костюм 1101');
    // Артикул бывает и с пробелом: цифра — во втором слове
    for (const [q, text] of [['арт. ck 900', 'ck 900'], ['артикул: mt 1101', 'mt 1101'], ['арт кх 12', 'кх 12'], ['артикул а 15/2', 'а 15/2'], ['костюм арт. ck 900', 'костюм ck 900'], ['арт. кст 101', 'кст 101'], ['арт.лмд 015', 'лмд 015'], ['артикул кст 101', 'кст 101'], ['артикул: № кст 101', 'кст 101']]) expect(articleText(q), q).toBe(text);
    for (const q of ['артроскоп', 'арт деко', 'арт деко 48', 'арт топ 48', 'артикул', 'арт', 'артем 1101', 'смарт 1101', '№']) expect(articleText(q), q).toBe(q);
  });

  it('основа слова: формы одного слова — вместе, похожие слова — врозь', () => {
    for (const list of [['халат', 'халаты', 'халатов', 'халатом'], ['шапочка', 'шапочки', 'шапочку'], ['белье', 'белья', 'бельем'], ['серия', 'серии', 'серий'], ['ортопедические', 'ортопедическое'], ['топ', 'топы'], ['майка', 'майки', 'майками'], ['хлопок', 'хлопка', 'хлопком'], ['рисунок', 'рисунки'], ['шапочек', 'шапочка']])
      expect(new Set(list.map(stem)).size, list.join()).toBe(1);
    const apart = ['тапочки', 'шапочка', 'майка', 'маска', 'белье', 'белый', 'белла', 'серия', 'серый', 'сабо', 'сабля'];
    expect(new Set(apart.map(stem)).size).toBe(apart.length);
    // Синоним находится и в другой форме
    expect(expandSynonyms('тапочка')).toContain('сабо');
    expect(expandSynonyms('белые майки')).toContain('белые футболка');
    // Фраза — в любом порядке и форме
    for (const q of ['хирургический костюм', 'костюм хирургический', 'хирургические костюмы']) expect(expandSynonyms(q), q).toContain('скраб');
    expect(expandSynonyms('костюм белый хирургический')).toContain('скраб белый');
    expect(expandSynonyms('халаты лабораторные')).toContain('халат');
  });

  it('ошибка в названии товара — не новое слово: звучит как синоним, специальность или «медицинский»', () => {
    const isMisprint = misprints(specialties);
    for (const w of ['кастюм', 'кастюмы', 'фудболка', 'холат', 'шапачка', 'джогеры', 'медецинский', 'медицынские', 'херург', 'стаматологов', 'тирапевт']) expect(isMisprint(w), w).toBe(true);
    for (const w of ['костюм', 'костюмы', 'халатов', 'футболка', 'чайка', 'крокус', 'тунис', 'салат', 'марка', 'белла', 'хирург', 'хирургия', 'медицинского', 'детский', 'цветами', 'разовый']) expect(isMisprint(w), w).toBe(false);
  });

  it('однокоренные слова: отбрасывается суффикс, а просто общее начало — ещё не корень', () => {
    const akin = (w: string, title: string) => rootOf(w) !== null && new RegExp(`(^|[^a-zа-я0-9])${rootOf(w)}`).test(title);
    for (const [w, title] of [
      ['хлопковый', 'халат из хлопка'], ['хлопковые', 'халат хлопок 100%'], ['флисовая', 'кофта «тепло» флис'], ['флиса', 'жилет флисовый'], ['кожи', 'туфли кожаные'], ['кожаная', 'сабо из натуральной кожи'],
      ['замшевые', 'сабо замша'], ['льняной', 'халат из льна'], ['вискозный', 'топ вискоза'], ['хирургический', 'костюм «хирург»'], ['стоматология', 'костюм для стоматологов'], ['медсестринский', 'сумка медсестры'],
      ['классический', 'халат «классика»'], ['студенческий', 'халат студента'], ['лабораторный', 'халат лаборанта'], ['перфорированные', 'сабо с перфорацией'], ['перфорация', 'туфли перфорированные'], ['женские', 'брюки для женщин'], ['женщин', 'костюм мед. жен. «ирис»'], ['мужская', 'халат для мужчин'],
    ] as const) expect(akin(w, title), `${w} — ${title}`).toBe(true);
    for (const [w, title] of [
      ['кардиолог', 'кардиган'], ['профимед', 'костюм «профи»'], ['ветеринар', 'куртка «ветер»'], ['женский', 'костюм «женева»'], ['женщин', 'халат «женьшень»'], ['мужской', 'костюм «мужество»'],
      ['кожи', 'чехол кожух'], ['белла', 'халат белый'], ['серия', 'халат серый'], ['цветной', 'халат белого цвета'], ['костюм', 'костюмы'], ['флис', 'жилет флисовый'],
    ] as const) expect(akin(w, title), `${w} — ${title}`).toBe(false);
  });

  it('размер в запросе: буквы, российский размер, обувь; остальные числа и слова — не размер', () => {
    expect(sizesOfWord('xl')).toEqual(expect.arrayContaining(['XL', 'L–XL']));
    expect(sizesOfWord('хл')).toEqual(sizesOfWord('xl'));
    expect(sizesOfWord('48')).toEqual(expect.arrayContaining(['L', 'L–XL', '48']));
    expect(sizesOfWord('48-50')).toEqual(expect.arrayContaining(['L', 'XL']));
    expect(sizesOfWord('38')).toEqual(expect.arrayContaining(['38', '38,5', '38–39']));
    expect(sizesOfWord('38')).not.toContain('M');
    for (const w of ['с', 'x', '10', '99', '1101', '170', 'топ', 'халат', 'mt-48', '48а']) expect(sizesOfWord(w), w).toEqual([]);
  });
});

describe('поиск по цвету, специальности и артикулу', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let supplierId: string;
  const before = { colors: [] as string[], specialties: [] as string[] };

  beforeAll(async () => {
    app = await bootApp();
    prisma = app.get(PrismaService);
    await resetDb(app);
    before.colors = (await prisma.color.findMany()).map((c) => c.id);
    before.specialties = (await prisma.specialty.findMany()).map((s) => s.id);
    await prisma.color.createMany({ data: COLORS.map(([name, hex, colorFamily]) => ({ name, hex, colorFamily })), skipDuplicates: true });
    const group = await prisma.specialtyGroup.findFirstOrThrow();
    const known = new Set((await prisma.specialty.findMany()).map((s) => s.name));
    await prisma.specialty.createMany({ data: specialties.filter((s) => !known.has(s.name)).map((s, i) => ({ name: s.name, slug: `words-${i}`, groupId: group.id })) });
  });
  beforeEach(async () => {
    await resetDb(app);
    const admin = await makeUser(app, 'admin@example.ru', 'admin');
    ({ supplierId } = await makeSupplier(app, admin, 'owner@sup.ru', '7707083893'));
    await prisma.supplier.update({ where: { id: supplierId }, data: { payoutStatus: 'active' } });
  });
  afterAll(async () => {
    // Справочники общие для всех файлов с тестами: своё убираем
    await resetDb(app);
    await prisma.color.deleteMany({ where: { id: { notIn: before.colors } } });
    await prisma.specialty.deleteMany({ where: { id: { notIn: before.specialties } } });
    await app.close();
  });

  type V = { color: string; size?: string; price?: number; stock?: number; sku?: string };
  let n = 0;
  async function product(title: string, variants: (string | V)[], opts: { category?: [string, string]; brand?: string; specialties?: string[]; externalId?: string; gender?: 'female' | 'male' } = {}) {
    const [slug, name] = opts.category ?? (/халат/i.test(title) ? ['halaty', 'Халаты'] : /брюки|джоггеры/i.test(title) ? ['bryuki', 'Брюки'] : ['kostyumy', 'Костюмы']);
    const category = await prisma.category.upsert({ where: { slug }, update: {}, create: { slug, name } });
    const brandName = opts.brand ?? 'МедТекс';
    const brand = await prisma.brand.upsert({ where: { name: brandName }, update: {}, create: { name: brandName, slug: `brand-${n}` } });
    const colorId = new Map((await prisma.color.findMany()).map((c) => [c.name, c.id]));
    const specs = await prisma.specialty.findMany({ where: { name: { in: opts.specialties ?? [] } } });
    n += 1;
    return prisma.product.create({
      data: {
        supplierId, brandId: brand.id, categoryId: category.id, title, slug: `w-${n}`, gender: opts.gender ?? 'unisex', moderationStatus: 'published', publishedAt: new Date(Date.now() - n * 1000), externalId: opts.externalId,
        specialties: { create: specs.map((s) => ({ specialtyId: s.id })) },
        variants: {
          create: variants.map((v, i) => {
            const x = typeof v === 'string' ? { color: v } : v;
            return { sku: x.sku ?? `W${n}-${i}`, size: x.size ?? 'M', colorId: colorId.get(x.color)!, price: (x.price ?? 3000) * 100, stock: x.stock ?? 3 };
          }),
        },
      },
    });
  }
  /** Остальные — новее: при равном ответе на запрос они были бы первыми */
  const older = (...list: { id: string }[]) => prisma.product.updateMany({ where: { id: { in: list.map((p) => p.id) } }, data: { publishedAt: new Date(Date.now() - 20 * 86_400_000) } });
  type Item = { title: string; color: string; price: number; sizes: string; images: (string | null)[] };
  const list = async (q: string, more: object = {}) => (await agent(app).get('/api/catalog/products').query({ q, ...more }).expect(200)).body as { total: number; didYouMean: string | null; items: Item[]; facets: { sizes: { value: string }[]; colors: { name: string }[]; price: { min: number; max: number } } };
  const titles = async (q: string, more: object = {}) => (await list(q, more)).items.map((i) => i.title);
  const hints = async (q: string) => (await agent(app).get('/api/catalog/suggest').query({ q }).expect(200)).body.products as { title: string; color: string; price: number }[];

  it('«белый халат»: только халаты, у которых белый есть в наличии; карточка — белая', async () => {
    const classic = await product('Халат «Классика»', [{ color: 'Бирюзовый', size: 'S', price: 2000 }, { color: 'Белый', size: 'L', price: 4000 }, { color: 'Белый', size: 'XL', price: 4500 }]);
    await product('Халат «Море»', ['Бирюзовый']);
    await product('Халат «Распроданный»', [{ color: 'Белый', stock: 0 }, 'Бирюзовый']);
    await product('Костюм «Актив»', ['Белый']);
    const white = await prisma.color.findUniqueOrThrow({ where: { name: 'Белый' } });
    const photo = (key: string, colorId: string | null, position: number) => ({ productId: classic.id, type: 'photo' as const, storageKey: `public/products/${classic.id}/${key}.webp`, colorId, position, isMain: position === 0, approved: true });
    await prisma.productMedia.createMany({ data: [photo('common', null, 0), photo('white', white.id, 1)] });

    for (const q of ['белый халат', 'Белый Халат', 'халат белый', 'белые халаты', 'халат белого цвета', 'белй халат', ',tksq [fkfn']) expect(await titles(q), q).toEqual(['Халат «Классика»']);
    const found = await list('белый халат');
    expect(found.items[0]).toMatchObject({ color: 'Белый', price: 400000, sizes: 'L, XL' });
    expect(found.items[0].images[0]).toContain('white_thumb');
    // Размеры и цены в фильтрах — белых вещей, а не бирюзовой S за 2000 ₽
    expect(found.facets.sizes.map((s) => s.value)).toEqual(['L', 'XL']);
    expect(found.facets.price).toEqual({ min: 400000, max: 450000 });
    expect(found.facets.colors.map((c) => c.name)).toEqual(['Белый', 'Бирюзовый']);
    // Без цвета в запросе карточка — по самому дешёвому варианту, как раньше
    expect((await list('классика')).items[0]).toMatchObject({ color: 'Бирюзовый', price: 200000 });

    // Фильтр размера — по белым: S есть только бирюзовая
    expect(await titles('белый халат', { size: 'S' })).toEqual([]);
    expect(await titles('белый халат', { size: 'XL' })).toEqual(['Халат «Классика»']);
    // Выбранный в фильтре цвет важнее названного: карточка — бирюзовая
    const teal = await prisma.color.findUniqueOrThrow({ where: { name: 'Бирюзовый' } });
    expect((await list('белый халат', { color: teal.id })).items[0]).toMatchObject({ color: 'Бирюзовый', price: 200000 });
  });

  it('«синие брюки»: сначала синие, потом тёмно-синие и васильковые; «тёмно-синие» — только они', async () => {
    await product('Брюки «Васильки»', ['Васильковый']);
    await product('Брюки «Ночь»', ['Тёмно-синий']);
    await product('Джоггеры «Флот»', ['Синий']);
    await product('Брюки «Небо»', [{ color: 'Тёмно-синий', price: 1000 }, { color: 'Синий', price: 5000 }]);
    await product('Брюки «Сталь»', ['Серый']);
    await product('Топ «Синева»', ['Серый']);
    const blue = await list('синие брюки');
    // В названии — раньше, чем только в категории («Джоггеры» — из раздела «Брюки»); внутри — точный цвет впереди
    expect(blue.items.map((i) => i.title)).toEqual(['Брюки «Небо»', 'Брюки «Васильки»', 'Брюки «Ночь»', 'Джоггеры «Флот»']);
    expect(blue.items[0]).toMatchObject({ color: 'Синий', price: 500000 });
    for (const q of ['тёмно-синие брюки', 'темно синие брюки', 'темносиние брюки', 'брюки темно-синего цвета']) expect((await titles(q)).sort(), q).toEqual(['Брюки «Небо»', 'Брюки «Ночь»']);
    // Сортировка по цене — по той цене, что на карточке: у «Неба» это синие за 5000 ₽, а не тёмно-синие за 1000 ₽
    const byPrice = await list('синие брюки', { sort: 'price_asc' });
    expect(byPrice.items.map((i) => i.price)).toEqual([300000, 300000, 300000, 500000]);
    expect(byPrice.items.at(-1)!.title).toBe('Брюки «Небо»');
  });

  it('цвет не путается с похожими словами, а слово в названии работает как имя', async () => {
    await product('Бельё компрессионное', ['Серый'], { category: ['aksessuary', 'Аксессуары'] });
    await product('Костюм «Серия А»', ['Розовый']);
    await product('Костюм «Белла»', ['Розовый']);
    await product('Топ «Актив»', ['Белый']);
    await product('Костюм «Белый ангел»', ['Розовый']);
    // Белый у этого костюма был, но кончился: предлагать вместо него бирюзовый по слову «белый» нельзя
    await product('Костюм белый', [{ color: 'Белый', stock: 0 }, 'Бирюзовый']);
    expect(await titles('белый')).toEqual(['Топ «Актив»', 'Костюм «Белый ангел»']);
    expect(await titles('белый ангел')).toEqual(['Костюм «Белый ангел»']);
    expect(await titles('серый')).toEqual(['Бельё компрессионное']);
    expect(await titles('бельё')).toContain('Бельё компрессионное');
    expect(await titles('бельё')).not.toContain('Топ «Актив»');
  });

  it('специальность: «для хирурга», «костюм хирурга», «медсестра»; «хирургический костюм» — по-прежнему любой костюм', async () => {
    await product('Костюм «Ритм»', ['Белый'], { specialties: ['Хирург'] });
    await product('Костюм «Хирург»', ['Белый'], { specialties: ['Терапевт'] });
    await product('Костюм «Смена»', ['Белый'], { specialties: ['Операционная медсестра'] });
    await product('Халат «Смена»', ['Белый'], { specialties: ['Хирург', 'Стоматолог-хирург'] });
    for (const q of ['хирург', 'для хирурга', 'хирургам']) {
      const found = await titles(q);
      // Слово в названии — выше, чем в специальностях
      expect(found[0], q).toBe('Костюм «Хирург»');
      expect(found.slice(1).sort(), q).toEqual(['Костюм «Ритм»', 'Халат «Смена»']);
    }
    expect((await titles('костюм хирурга')).sort()).toEqual(['Костюм «Ритм»', 'Костюм «Хирург»']);
    expect(await titles('медсестра')).toEqual(['Костюм «Смена»']);
    expect(await titles('халат стоматолога')).toEqual(['Халат «Смена»']);
    expect(await titles('стаматолог')).toEqual(['Халат «Смена»']);
    expect(await titles('белый халат хирурга')).toEqual(['Халат «Смена»']);
    expect((await titles('хирургический костюм')).sort()).toEqual(['Костюм «Ритм»', 'Костюм «Смена»', 'Костюм «Хирург»']);
    // «Врач» ничего не уточняет
    expect(await titles('халат для врача')).toEqual(['Халат «Смена»']);
  });

  it('артикул: модели и размера, целиком и началом, с любыми разделителями; точный — первым', async () => {
    await product('Костюм «Длинный»', ['Белый'], { externalId: 'MT-11012' });
    await product('Костюм «Точный»', [{ color: 'Белый', sku: 'MT-1101-TL-M' }, { color: 'Бирюзовый', sku: 'MT-1101-TL-L', stock: 0 }], { externalId: 'MT-1101' });
    await product('Халат «Цифры»', ['Белый'], { externalId: '740042' });
    await product('Костюм «Размер 42»', [{ color: 'Белый', sku: 'KH-42-M' }]);
    for (const q of ['MT-1101', 'mt1101', 'MT 1101', 'mt_1101', 'ЬЕ-1101']) expect(await titles(q), q).toEqual(['Костюм «Точный»', 'Костюм «Длинный»']);
    expect((await titles('1101')).sort()).toEqual(['Костюм «Длинный»', 'Костюм «Точный»']);
    for (const q of ['MT-1101-TL-M', 'mt1101tlm', 'mt 1101 tl m', 'MT-1101-TL-L']) expect(await titles(q), q).toEqual(['Костюм «Точный»']);
    expect(await titles('костюм mt-1101-tl')).toEqual(['Костюм «Точный»']);
    expect(await titles('740042')).toEqual(['Халат «Цифры»']);
    expect(await titles('7400')).toEqual(['Халат «Цифры»']);
    // Короткое — не артикул: только слово в названии
    expect(await titles('42')).toEqual(['Костюм «Размер 42»']);
    expect(await titles('M')).toEqual([]);
    expect(await titles('mt-1199')).toEqual([]);
  });

  it('верно написанное слово — не опечатка: похожие слова в названиях его не подменяют', async () => {
    for (let i = 0; i < 8; i++) await product(`${i % 2 ? 'Шапочка' : 'Шапочки'} «Модель ${i}»`, ['Белый'], { category: ['aksessuary', 'Аксессуары'] });
    await product('Маска защитная', ['Голубой'], { category: ['aksessuary', 'Аксессуары'] });
    await product('Халат мужской белый', ['Белый']);
    const clogs = await product('Сабо «Комфорт»', ['Белый'], { category: ['obuv', 'Обувь'] });
    const crocs = await product('Сабо Crocs Bistro', ['Чёрный'], { category: ['obuv', 'Обувь'], brand: 'Crocs' });
    const tee = await product('Футболка «Актив»', ['Белый'], { category: ['topy', 'Топы'] });
    const suit = await product('Костюм «Базис»', ['Бирюзовый']);
    const bella = await product('Костюм «Белла»', ['Розовый']);
    const linen = await product('Бельё компрессионное', ['Серый'], { category: ['aksessuary', 'Аксессуары'] });
    await older(clogs, crocs, tee, suit, bella, linen);
    for (const q of ['тапочки', 'тапочка', 'Тапки']) expect((await titles(q)).sort(), q).toEqual(['Сабо Crocs Bistro', 'Сабо «Комфорт»']);
    // Подсказки — и пока слово набирают
    for (const q of ['тапоч', 'тапочк', 'тапочки']) expect((await hints(q)).map((p) => p.title).sort(), q).toEqual(['Сабо Crocs Bistro', 'Сабо «Комфорт»']);
    expect(await hints('майк')).toMatchObject([{ title: 'Футболка «Актив»' }]);
    expect(await hints('тапо')).toEqual([]);
    for (const q of ['майка', 'майки']) expect(await titles(q), q).toEqual(['Футболка «Актив»']);
    for (const q of ['скраб', 'crhf,']) expect((await titles(q)).sort(), q).toEqual(['Костюм «Базис»', 'Костюм «Белла»']);
    for (const q of ['бельё', 'белья']) expect(await titles(q), q).toEqual(['Бельё компрессионное']);
    expect(await titles('белла')).toEqual(['Костюм «Белла»']);
    // Опечатки, формы слова и другая раскладка находятся как раньше
    for (const q of ['шапачка', 'шапочку', 'ifgjxrf', 'колпаки']) expect(await titles(q), q).toHaveLength(8);
    // Однокоренной синоним — наравне с набранным словом, остальные синонимы — после
    await older(await product('Блуза «Лето»', ['Белый'], { category: ['topy', 'Топы'] }));
    await product('Топ «Новый»', ['Белый'], { category: ['topy', 'Топы'] });
    expect((await titles('блузка')).slice(0, 2)).toEqual(['Блуза «Лето»', 'Топ «Новый»']);
    for (const q of ['кастюм', 'rjcn.v', 'костюмы', 'rfcn.v']) expect((await titles(q)).sort(), q).toEqual(['Костюм «Базис»', 'Костюм «Белла»']);
  });

  it('слово с ошибкой: сначала исправленное и синонимы, потом просто похожее', async () => {
    await product('Халат белый', ['Белый']);
    await older(await product('Накидка', ['Серый'], { category: ['odezhda-bellis', 'Беллис'] }));
    // «Беллис» — в названии раздела, «белый» — только похоже
    expect(await titles('беллис')).toEqual(['Накидка']);
    expect(await titles('белли')).toEqual(['Накидка', 'Халат белый']);
  });

  it('название модели совпало с раскупленным цветом: товар находится по нему, но после вещей этого цвета', async () => {
    await product('Топ «Персик»', [{ color: 'Персиковый', stock: 0 }, 'Белый'], { category: ['topy', 'Топы'] });
    await product('Костюм "Графит"', [{ color: 'Графит', stock: 0 }, 'Белый']);
    await product('Халат медицинский белый на кнопках', [{ color: 'Белый', stock: 0 }, 'Голубой']);
    for (const q of ['Топ «Персик»', 'топ персик', 'персик', 'njg gthcbr']) expect(await titles(q), q).toEqual(['Топ «Персик»']);
    for (const q of ['Костюм «Графит»', 'графит']) expect(await titles(q), q).toEqual(['Костюм "Графит"']);
    for (const q of ['Халат медицинский белый на кнопках', 'халат медицинский  белый, на кнопках']) expect(await list(q), q).toMatchObject({ items: [{ title: 'Халат медицинский белый на кнопках', color: 'Голубой' }] });
    // Слово после закрытых кавычек — уже не имя
    await product('Халат "Море" белый', [{ color: 'Белый', stock: 0 }, 'Голубой']);
    await product('Халат «Море» белый', [{ color: 'Белый', stock: 0 }, 'Голубой']);
    expect(await titles('белый')).toEqual(['Топ «Персик»', 'Костюм "Графит"']);
    // Цвет, а не имя: голубой халат по «белый халат» не предлагаем
    for (const q of ['белый халат', 'халат белый', 'белый', 'халат на кнопках белый']) expect(await titles(q), q).not.toContain('Халат медицинский белый на кнопках');

    const peach = await product('Топ «Лето»', ['Персиковый'], { category: ['topy', 'Топы'] });
    const gray = await product('Костюм «Сталь»', ['Графит']);
    await older(peach, gray);
    expect(await titles('топ персик')).toEqual(['Топ «Лето»', 'Топ «Персик»']);
    expect(await titles('графит')).toEqual(['Костюм «Сталь»', 'Костюм "Графит"']);
  });

  it('цвет только словом в названии — после близкого оттенка в наличии', async () => {
    await product('Халат белый с синей отделкой', ['Белый']);
    await older(await product('Халат «Море»', ['Синий']), await product('Халат «Ночь»', ['Тёмно-синий']));
    expect(await titles('синий халат')).toEqual(['Халат «Море»', 'Халат «Ночь»', 'Халат белый с синей отделкой']);
  });

  it('опечатка в цвете: то же правило наличия, что у цвета без опечатки', async () => {
    await product('Халат медицинский белый на кнопках', [{ color: 'Белый', stock: 0 }, 'Голубой']);
    await product('Бельё «Белая ночь»', ['Розовый']);
    for (const q of ['халат белый', 'халат белй', 'халат бклый', 'бельй халат', 'халат беоый', 'халат белаяя']) expect(await titles(q), q).toEqual([]);
    await product('Халат «Классика»', ['Белый', 'Голубой']);
    for (const q of ['халат белй', 'халат бклый', 'бельй халат', 'халат беоый', 'халат белаяя']) expect(await list(q), q).toMatchObject({ total: 1, items: [{ title: 'Халат «Классика»', color: 'Белый' }] });
    // Похоже на цвет, но это слово из названия
    await product('Костюм «Серия А»', ['Розовый']);
    expect(await titles('серий')).toEqual(['Костюм «Серия А»']);
  });

  it('артикул в том виде, в каком он написан на странице товара', async () => {
    await product('Костюм «Длинный»', ['Белый'], { externalId: 'MT-11012' });
    await older(await product('Костюм «Точный»', ['Белый'], { externalId: 'MT-1101' }));
    for (const q of ['MT-1101', 'арт. MT-1101', 'арт MT-1101', 'артикул MT-1101', 'Артикул: MT-1101', '№MT-1101', '#MT-1101', 'MT-1101,', 'MT-1101.', 'арт. ЬЕ-1101']) expect(await titles(q), q).toEqual(['Костюм «Точный»', 'Костюм «Длинный»']);
    for (const q of ['артикул 1101', '№1101', '№ 1101', '1101,']) expect((await titles(q)).sort(), q).toEqual(['Костюм «Длинный»', 'Костюм «Точный»']);
  });

  it('артикул размера: карточка того цвета, чей артикул набрали', async () => {
    await product('Костюм «Точный»', [
      { color: 'Белый', sku: 'MT-1101-WH-M', price: 2000 }, { color: 'Чёрный', sku: 'MT-1101-BK-M', price: 5000 }, { color: 'Синий', sku: 'MT-1101-BL-M', price: 4000, stock: 0 },
    ], { externalId: 'MT-1101' });
    await product('Костюм «Соседний»', [{ color: 'Белый', sku: 'X-1', price: 3000 }, { color: 'Чёрный', sku: 'MT-1101-BK-M', price: 9000 }]);
    for (const q of ['MT-1101-BK-M', 'MT1101BKM', 'арт. mt-1101-bk-m']) {
      expect((await list(q)).items.map((i) => [i.title, i.color, i.price]), q).toEqual([['Костюм «Точный»', 'Чёрный', 500_000], ['Костюм «Соседний»', 'Чёрный', 900_000]]);
    }
    expect(await hints('MT-1101-BK-M')).toMatchObject([{ color: 'Чёрный', price: 500_000 }, { color: 'Чёрный' }]);
    // Сортировка — по той цене, что на карточке
    expect((await list('MT-1101-BK-M', { sort: 'price_desc' })).items.map((i) => i.price)).toEqual([900_000, 500_000]);
    // Этого цвета нет, набрана модель или цвет выбран в фильтре — карточка как обычно
    for (const q of ['MT-1101-BL-M', 'MT-1101']) expect((await list(q)).items[0], q).toMatchObject({ title: 'Костюм «Точный»', color: 'Белый', price: 200_000 });
    const white = await prisma.color.findUniqueOrThrow({ where: { name: 'Белый' } });
    expect((await list('MT-1101-BK-M', { color: white.id })).items[0]).toMatchObject({ color: 'Белый', price: 200_000 });
  });

  it('в фильтре выбран другой цвет, чем в запросе: размеры и цены в фильтрах — как у найденных вещей', async () => {
    await product('Халат «Классика»', [{ color: 'Бирюзовый', size: 'S', price: 2000 }, { color: 'Бирюзовый', size: 'M', price: 2000 }, { color: 'Белый', size: 'XL', price: 4500 }]);
    const teal = await prisma.color.findUniqueOrThrow({ where: { name: 'Бирюзовый' } });
    process.env.CATALOG_CACHE = 'on';
    try {
      expect((await list('белый халат')).facets).toMatchObject({ sizes: [{ value: 'XL' }], price: { min: 450_000, max: 450_000 } });
      const found = await list('белый халат', { color: teal.id });
      expect(found.items[0]).toMatchObject({ color: 'Бирюзовый', price: 200_000 });
      expect(found.facets.sizes.map((s) => s.value)).toEqual(['S', 'M', 'XL']);
      expect(found.facets.price).toEqual({ min: 200_000, max: 450_000 });
    } finally {
      process.env.CATALOG_CACHE = 'off';
    }
  });

  it('размер в запросе: вещь есть в этом размере, а с цветом — в этом размере и цвете', async () => {
    await product('Халат «Классика»', [{ color: 'Белый', size: 'M', price: 2000 }, { color: 'Белый', size: 'L', price: 3000 }, { color: 'Бирюзовый', size: 'XL', price: 1000 }]);
    await product('Халат «Большой»', [{ color: 'Белый', size: 'XL', price: 4000 }, { color: 'Белый', size: 'L', stock: 0 }]);
    await product('Халат «Двойной»', [{ color: 'Белый', size: 'L–XL', price: 5000 }]);
    await product('Сабо «Комфорт»', [{ color: 'Белый', size: '38' }, { color: 'Белый', size: '39' }], { category: ['obuv', 'Обувь'] });
    for (const q of ['халат 48', 'халат L', 'халат размер 48', 'халат р. 48', 'халат р.48', '[fkfn 48']) expect((await titles(q)).sort(), q).toEqual(['Халат «Двойной»', 'Халат «Классика»']);
    for (const q of ['белый халат XL', 'белый халат хл', 'белый халат 50']) expect((await titles(q)).sort(), q).toEqual(['Халат «Большой»', 'Халат «Двойной»']);
    expect((await list('халат 48', { sort: 'price_asc' })).items[0]).toMatchObject({ title: 'Халат «Классика»', color: 'Белый', price: 300_000, sizes: 'L' });
    expect(await titles('сабо 38')).toEqual(['Сабо «Комфорт»']);
    expect(await titles('сабо 42')).toEqual([]);
    expect((await hints('белый халат xl')).map((p) => p.title).sort()).toEqual(['Халат «Большой»', 'Халат «Двойной»']);
    // Размер из фильтра важнее набранного
    expect(await titles('халат 48', { size: 'M' })).toEqual(['Халат «Классика»']);
    // Число в названии по-прежнему находится и без такого размера в наличии
    await product('Халат «Модель 48»', [{ color: 'Белый', size: 'S' }]);
    expect(await titles('халат 48')).toContain('Халат «Модель 48»');
    // Один размер без других слов — как раньше, только слово в названии
    expect(await titles('48')).toEqual(['Халат «Модель 48»']);
  });

  it('число из названия модели: эта модель — первой, за ней вещи такого размера', async () => {
    // Нужная модель — старше почти всех остальных
    for (let i = 79; i >= 20; i--) await product(`Костюм «Модель ${i}»`, [{ color: 'Белый', size: 'M' }, { color: 'Белый', size: 'L' }]);
    for (const q of ['модель 48', 'модели 48', 'костюм модель 48', 'Костюм «Модель 48»', 'кастюм модель 48', 'vjltkm 48']) {
      expect((await titles(q))[0], q).toBe('Костюм «Модель 48»');
      expect((await hints(q))[0].title, q).toBe('Костюм «Модель 48»');
    }
    await older(await product('Костюм женский «Актив 48»', [{ color: 'Белый', size: 'S' }]));
    await product('Костюм женский «Актив 50»', [{ color: 'Белый', size: 'L' }]);
    for (const q of ['актив 48', 'костюм актив 48']) expect(await titles(q), q).toEqual(['Костюм женский «Актив 48»', 'Костюм женский «Актив 50»']);
  });

  it('число в названии и размер: вещи этого размера — выше чужой модели с таким числом', async () => {
    await older(await product('Халат «Классика»', [{ color: 'Белый', size: 'L' }]));
    await product('Халат «Модель 48»', [{ color: 'Белый', size: 'S' }]);
    for (const q of ['халат 48', 'халат размер 48']) expect(await titles(q), q).toEqual(['Халат «Классика»', 'Халат «Модель 48»']);
  });

  it('число в названии, а размер — в другом цвете: товар и его карточка — как без размера', async () => {
    await product('Халат «Модель 48»', [{ color: 'Белый', size: 'S', price: 2000 }, { color: 'Голубой', size: 'L', price: 3000 }]);
    const white = await prisma.color.findUniqueOrThrow({ where: { name: 'Белый' } });
    for (const [q, more] of [['белый халат модель 48', {}], ['халат модель 48', { color: white.id }], ['Халат «Модель 48»', {}]] as const) expect((await list(q, more)).items, q).toMatchObject([{ color: 'Белый', price: 200_000 }]);
    // Набрали размер — карточка этого размера
    expect((await list('халат 48')).items).toMatchObject([{ color: 'Голубой', price: 300_000, sizes: 'L' }]);
    // «Халат 48-50» — размеры, а не имя
    await product('Халат медицинский приталенный 46-48', [{ color: 'Белый', size: 'S', price: 1000 }, { color: 'Белый', size: 'L', price: 2500 }]);
    await product('Халат свободный 48/170', [{ color: 'Белый', size: 'S', price: 1000 }, { color: 'Белый', size: 'L', price: 2500 }]);
    for (const q of ['халат приталенный 48', 'халат 46 48', 'халат свободный 48']) expect((await list(q)).items.filter((i) => i.title !== 'Халат «Модель 48»'), q).toContainEqual(expect.objectContaining({ price: 250_000, sizes: 'L' }));
  });

  it('найдено по числу в названии, размера нет: карточка — с выбранными в фильтре цветом и ценой', async () => {
    await product('Халат «Модель 48»', [{ color: 'Белый', size: 'S', price: 2000 }, { color: 'Голубой', size: 'S', price: 3000 }, { color: 'Голубой', size: 'M', price: 5000 }]);
    await product('Халат «Классика»', [{ color: 'Голубой', size: 'L', price: 6000 }, { color: 'Голубой', size: 'S', price: 4500 }]);
    const blue = await prisma.color.findUniqueOrThrow({ where: { name: 'Голубой' } });
    const cards = async (more: object) => (await list('халат 48', { ...more, sort: 'price_asc' })).items.map((i) => [i.title, i.color, i.price]);
    expect(await cards({ color: blue.id })).toEqual([['Халат «Модель 48»', 'Голубой', 300_000], ['Халат «Классика»', 'Голубой', 600_000]]);
    expect(await cards({ priceFrom: 4000 })).toEqual([['Халат «Модель 48»', 'Голубой', 500_000], ['Халат «Классика»', 'Голубой', 600_000]]);
  });

  it('«костюм хирургический»: слово есть в названии другой вещи, порядок слов и форма не важны', async () => {
    const surgeon = await product('Костюм «Хирург»', ['Белый']);
    const tagged = await product('Костюм «Ритм»', ['Белый'], { specialties: ['Хирург'] });
    const tee = await product('Футболка «Хирург»', ['Белый'], { category: ['topy', 'Топы'] });
    const dental = await product('Костюм для стоматологов', ['Белый']);
    const scrubs = await product('Футболка «Ритм»', ['Белый'], { category: ['topy', 'Топы'], specialties: ['Хирург'] });
    const gown = await product('Халат хирургический', ['Белый']);
    await older(surgeon, tagged, tee, dental, scrubs, gown);
    await product('Костюм «Базис»', ['Белый']);
    await product('Халат «Хирург»', ['Белый']);
    await product('Халат стоматологический', ['Белый']);
    const check = async () => {
      for (const q of ['костюм хирургический', 'хирургический костюм', 'хирургические костюмы', 'костюмы хирургические', 'rjcn.v [bhehubxtcrbq']) {
        const found = await titles(q);
        expect(found[0], q).toBe('Костюм «Хирург»');
        expect(found.slice(1).sort(), q).toEqual(['Костюм «Базис»', 'Костюм «Ритм»', 'Костюм для стоматологов']);
      }
      for (const q of ['хирургическая футболка', 'футболка хирургическая']) expect(await titles(q), q).toEqual(['Футболка «Хирург»', 'Футболка «Ритм»']);
      for (const q of ['стоматологический костюм', 'костюм стоматологический']) expect(await titles(q), q).toEqual(['Костюм для стоматологов']);
    };
    await check();
    // Набранное слово — выше однокоренного
    for (const q of ['халат хирургический', 'хирургический халат']) expect(await titles(q), q).toEqual(['Халат хирургический', 'Халат «Хирург»']);
    // Раскупленный халат ничего не меняет
    await prisma.productVariant.updateMany({ where: { productId: gown.id }, data: { stock: 0 } });
    await check();
  });

  it('однокоренные слова названия: «женские» и «для женщин», «хлопковый» и «из хлопка» — после точных', async () => {
    await product('Брюки для женщин', ['Белый']);
    await older(await product('Брюки женские «Лайт»', ['Белый']));
    expect(await titles('брюки женские')).toEqual(['Брюки женские «Лайт»', 'Брюки для женщин']);
    expect(await titles('брюки для женщин')).toEqual(['Брюки для женщин', 'Брюки женские «Лайт»']);
    await product('Халат из хлопка', ['Белый']);
    await older(await product('Халат хлопковый', ['Белый']));
    await product('Костюм из хлопка', ['Белый']);
    expect(await titles('халат хлопковый')).toEqual(['Халат хлопковый', 'Халат из хлопка']);
    expect(await titles('костюм хлопковый')).toEqual(['Костюм из хлопка']);
  });

  it('опечатка в названии одного товара не мешает исправлять её в запросе', async () => {
    const wrong = await product('Кастюм медицинский', ['Белый']);
    await older(wrong);
    for (const name of ['Ритм', 'Базис', 'Актив']) await product(`Костюм «${name}»`, ['Белый']);
    await product('Футболка «Актив»', ['Белый'], { category: ['topy', 'Топы'] });
    await product('Фудболка поло', ['Белый'], { category: ['topy', 'Топы'] });
    for (const q of ['кастюм', 'кастюмы', 'белый кастюм']) expect(await titles(q), q).toHaveLength(4);
    // Набрали именно так, как в названии, — этот товар первым
    for (const q of ['кастюм', 'кастюм медицинский']) expect((await titles(q))[0], q).toBe('Кастюм медицинский');
    expect((await titles('кастюм ритм'))).toEqual(['Костюм «Ритм»']);
    expect(await titles('фудболка')).toHaveLength(2);
    await prisma.productVariant.updateMany({ where: { productId: wrong.id }, data: { stock: 0 } });
    for (const q of ['кастюм', 'кастюмы', 'белый кастюм']) expect(await titles(q), q).toHaveLength(3);
  });

  it('материал в названии: «хлопок», «из хлопка» и «хлопковый» — одно и то же', async () => {
    for (const title of ['Костюм медицинский из хлопка', 'Халат из хлопка', 'Халат хлопковый', 'Халат медицинский хлопок 100%', 'Костюм «Базис»']) await product(title, ['Белый']);
    for (const title of ['Жилет флисовый', 'Кофта «Тепло» флис']) await product(title, ['Серый'], { category: ['topy', 'Топы'] });
    for (const title of ['Туфли медицинские кожаные', 'Сабо из натуральной кожи']) await product(title, ['Белый'], { category: ['obuv', 'Обувь'] });
    for (const q of ['костюм хлопок', 'хлопок костюм', 'медицинский костюм хлопок', 'костюмы из хлопка', 'хлопковый костюм']) expect(await titles(q), q).toEqual(['Костюм медицинский из хлопка']);
    for (const q of ['халат хлопок', 'халат из хлопка', 'хлопковый халат']) expect((await titles(q)).sort(), q).toEqual(['Халат из хлопка', 'Халат медицинский хлопок 100%', 'Халат хлопковый']);
    expect(await titles('хлопок')).toHaveLength(4);
    for (const q of ['жилет из флиса', 'жилет флис', 'флисовый жилет']) expect(await titles(q), q).toEqual(['Жилет флисовый']);
    for (const q of ['флисовая кофта', 'кофта из флиса']) expect(await titles(q), q).toEqual(['Кофта «Тепло» флис']);
    for (const q of ['туфли из кожи', 'кожаные туфли']) expect(await titles(q), q).toEqual(['Туфли медицинские кожаные']);
    expect((await titles('кожаные сабо'))[0]).toBe('Сабо из натуральной кожи');
  });

  it('слова верные, а такой вещи на витрине нет — показываем похожую; как только она есть, похожие не нужны', async () => {
    await product('Костюм с эластаном «Софт»', ['Белый']);
    await product('Халат белый', ['Белый']);
    await product('Топ эластичный', ['Белый'], { category: ['topy', 'Топы'] });
    await product('Бельё компрессионное', [{ color: 'Серый', stock: 0 }], { category: ['aksessuary', 'Аксессуары'] });
    for (const q of ['эластичный костюм', 'костюм эластичный', "'kfcnbxysq rjcn.v"]) expect(await titles(q), q).toEqual(['Костюм с эластаном «Софт»']);
    expect(await prisma.searchEmptyQuery.count()).toBe(0);
    // Одно слово похожим не подменяем, даже с размером, цветом или полом: белый халат — не бельё
    for (const q of ['бельё', 'женское бельё', 'бельё 46', 'белое бельё', 'красный костюм']) expect(await titles(q), q).toEqual([]);
    const suit = await product('Костюм эластичный', [{ color: 'Белый', stock: 0 }]);
    expect(await titles('эластичный костюм')).toEqual(['Костюм с эластаном «Софт»']);
    await prisma.productVariant.updateMany({ where: { productId: suit.id }, data: { stock: 1 } });
    expect(await titles('эластичный костюм')).toEqual(['Костюм эластичный']);
  });

  it('«женские сабо»: пол — из названия, потом из карточки товара, потом унисекс', async () => {
    const shoes: [string, string] = ['obuv', 'Обувь'];
    await product('Кроксы «Волна»', ['Белый'], { category: shoes, gender: 'female' });
    await product('Сабо «Light»', ['Белый'], { category: shoes });
    await product('Сабо «Мастер»', ['Белый'], { category: shoes, gender: 'male' });
    await product('Сабо ортопедические', ['Белый'], { category: shoes, gender: 'female' });
    await product('Халат «Классика»', ['Белый']);
    await product('Халат мужской на кнопках', ['Белый']);
    await product('Халат «Стиль»', ['Белый'], { gender: 'female' });
    await product('Халат женский', ['Белый'], { gender: 'female' });
    // Слова «женский» в названиях сабо нет. Сначала всё женское, вместе с синонимами, унисекс — последним
    for (const q of ['женские сабо', 'сабо женские', 'сабо для женщин', ';tycrbt cf,j']) expect(await titles(q), q).toEqual(['Сабо ортопедические', 'Кроксы «Волна»', 'Сабо «Light»']);
    for (const q of ['мужские сабо', 'сабо мужские']) expect(await titles(q), q).toEqual(['Сабо «Мастер»', 'Сабо «Light»']);
    expect(await titles('женские кроксы')).toEqual(['Кроксы «Волна»', 'Сабо ортопедические', 'Сабо «Light»']);
    // Унисекс, который по названию мужской, женщинам не предлагаем
    for (const q of ['женский халат', 'халат женский']) expect(await titles(q), q).toEqual(['Халат женский', 'Халат «Стиль»', 'Халат «Классика»']);
    expect((await titles('халат жен.')).at(-1)).toBe('Халат «Классика»');
    expect(await titles('мужской халат')).toEqual(['Халат мужской на кнопках', 'Халат «Классика»']);
    // Вещь только для мужчин женской не притворяется
    await prisma.product.updateMany({ where: { title: { startsWith: 'Сабо' } }, data: { gender: 'male' } });
    await prisma.product.updateMany({ where: { title: { startsWith: 'Кроксы' } }, data: { gender: 'male' } });
    expect(await list('женские сабо')).toMatchObject({ total: 0, didYouMean: null });
  });

  it('мужское — выше унисекса: и названное синонимом, и при сортировке по цене и новизне', async () => {
    await product('Халат для посетителей одноразовый', [{ color: 'Белый', price: 60 }]);
    await product('Халат «Классика»', [{ color: 'Белый', price: 1500 }]);
    await product('Халат мужской на кнопках', [{ color: 'Белый', price: 3300 }]);
    await product('Халат «Павлов»', [{ color: 'Белый', price: 1900 }], { gender: 'male' });
    await product('Халат «Стиль»', [{ color: 'Белый', price: 100 }], { gender: 'female' });
    const all = ['Халат «Павлов»', 'Халат мужской на кнопках', 'Халат для посетителей одноразовый', 'Халат «Классика»'];
    expect(await titles('мужской халат', { sort: 'price_asc' })).toEqual(all);
    expect(await titles('мужской халат', { sort: 'price_desc' })).toEqual([all[1], all[0], all[3], all[2]]);
    for (const sort of ['new', 'popular']) expect(await titles('халат для мужчин', { sort }), sort).toEqual([all[1], all[0], all[2], all[3]]);
    // Страницы — части того же порядка
    const pages = await Promise.all([1, 2].map((page) => titles('мужской халат', { sort: 'price_asc', perPage: 2, page })));
    expect(pages.flat()).toEqual(all);
    // О поле не спросили — порядок только по цене
    expect((await titles('халат', { sort: 'price_asc' })).slice(0, 3)).toEqual(['Халат для посетителей одноразовый', 'Халат «Стиль»', 'Халат «Классика»']);
    await product('Костюм для роддома', ['Белый']);
    await older(await product('Хирургичка мужская', ['Белый'], { gender: 'male' }));
    expect(await titles('мужской костюм')).toEqual(['Хирургичка мужская', 'Костюм для роддома']);
  });

  it('похожее, но другое слово — не замена: честно «ничего не нашли», запрос — в журнал', async () => {
    await product('Халат медицинский', ['Белый']);
    await product('Халат одноразовый', ['Белый']);
    await product('Бахилы многоразовые тканевые', ['Белый'], { category: ['aksessuary', 'Аксессуары'] });
    await product('Костюм «Кармен»', ['Белый']);
    await product('Костюм летний', ['Белый']);
    // Все эти слова на витрине есть, но у других вещей
    for (const title of ['Колпак детский', 'Бахилы одноразовые, белые', 'Фартук с карманами', 'Фартук «Лето»']) await product(title, [{ color: 'Серый', stock: title.startsWith('Бахилы') ? 0 : 3 }], { category: ['aksessuary', 'Аксессуары'] });
    const nothing = ['детский халат', 'халат многоразовый', 'бахилы одноразовые', 'костюм с карманами'];
    for (const q of nothing) expect(await titles(q), q).toEqual([]);
    expect((await prisma.searchEmptyQuery.findMany()).map((x) => x.query).sort()).toEqual([...nothing].sort());
    expect(await hints('детский халат')).toEqual([]);
    expect(await titles('костюм на лето')).toEqual(['Костюм летний']);
  });

  it('«жилетка» — и «жилет», «лабораторный» — и «лаборант», «перфорированные» — и «с перфорацией»', async () => {
    const shoes: [string, string] = ['obuv', 'Обувь'];
    await product('Жилетка тёплая', ['Белый']);
    await product('Жилет стёганый', ['Белый']);
    await product('Сабо «Каролина» с перфорацией', ['Белый'], { category: shoes });
    await product('Туфли перфорированные', ['Белый'], { category: shoes });
    await product('Халат «Классика»', ['Белый']);
    await older(await product('Халат лаборанта', ['Белый']));
    expect(await titles('жилетка')).toEqual(['Жилетка тёплая', 'Жилет стёганый']);
    expect(await titles('жилет')).toHaveLength(2);
    expect(await titles('сабо перфорированные')).toEqual(['Сабо «Каролина» с перфорацией', 'Туфли перфорированные']);
    expect(await titles('лабораторный халат')).toEqual(['Халат лаборанта', 'Халат «Классика»']);
  });

  it('вещь с похожим именем не встаёт выше той, которую искали', async () => {
    await product('Кардиган медицинский', ['Белый'], { category: ['topy', 'Топы'] });
    await product('Костюм «Профи»', ['Белый']);
    await product('Халат «Женьшень»', ['Белый']);
    await product('Костюм «Женева»', ['Белый'], { gender: 'male' });
    await product('Халат «Доктор»', ['Белый'], { specialties: ['Кардиолог'] });
    await product('Сабо «Light»', ['Белый'], { category: ['obuv', 'Обувь'], brand: 'ПрофиМед' });
    await product('Халат для женщин', ['Белый']);
    await product('Костюм женский «Аврора»', ['Белый']);
    for (const q of ['кардиолог', 'халат кардиолога']) expect(await titles(q), q).toEqual(['Халат «Доктор»']);
    expect((await hints('кардиолог')).map((p) => p.title)).toEqual(['Халат «Доктор»']);
    expect(await titles('профимед')).toEqual(['Сабо «Light»']);
    expect((await titles('халат женский'))[0]).toBe('Халат для женщин');
    expect(await titles('костюм для женщин')).toEqual(['Костюм женский «Аврора»', 'Костюм «Профи»']);
  });

  it('размеры, перечисленные в названии, — не имя модели', async () => {
    await product('Брюки женские 46, 48, 50', [{ color: 'Белый', size: 'L' }, { color: 'Белый', size: 'M', stock: 0 }]);
    await product('Костюм женский 44, 46, 48, 50', ['S', 'M', 'L', 'XL'].map((size) => ({ color: 'Белый', size })));
    await product('Костюм свободный 46 48 50', ['M', 'L', 'XL'].map((size) => ({ color: 'Белый', size })));
    await older(await product('Брюки женские прямые', [{ color: 'Белый', size: 'M' }]));
    for (const q of ['брюки женские 46', 'женские брюки 46', 'брюки для женщин 46']) expect(await titles(q), q).toEqual(['Брюки женские прямые', 'Брюки женские 46, 48, 50']);
    expect((await list('костюм женский 44')).items[0]).toMatchObject({ title: 'Костюм женский 44, 46, 48, 50', sizes: 'S' });
    expect((await list('костюм свободный 46')).items[0]).toMatchObject({ title: 'Костюм свободный 46 48 50', sizes: 'M' });
    // Число после слова о поле — размер, даже если оно одно
    await product('Халат мужской 52', [{ color: 'Белый', size: 'L' }]);
    await older(await product('Халат мужской на кнопках', [{ color: 'Белый', size: 'XXL' }]));
    expect(await titles('халат мужской 52')).toEqual(['Халат мужской на кнопках', 'Халат мужской 52']);
    // Состав ткани — не размеры: «48» здесь осталось именем
    await older(await product('Костюм «Актив» 48 65% хлопок', [{ color: 'Белый', size: 'S' }]));
    await product('Костюм «Актив» новый', [{ color: 'Белый', size: 'L' }]);
    expect(await titles('актив 48')).toEqual(['Костюм «Актив» 48 65% хлопок', 'Костюм «Актив» новый']);
  });

  it('«медецинский» в названии и в запросе: находится то же, что и без ошибки', async () => {
    await product('Халат медецинский «Айболит»', ['Белый']);
    await product('Халат «Классика»', ['Белый']);
    for (const name of ['Ритм', 'Базис']) await product(`Костюм «${name}»`, ['Белый']);
    for (const q of ['медецинский костюм', 'костюм медецинский', 'медецинские костюмы', 'медицинский костюм']) expect((await titles(q)).sort(), q).toEqual(['Костюм «Базис»', 'Костюм «Ритм»']);
    for (const q of ['медецинский халат', 'медицинский халат']) expect((await titles(q)).sort(), q).toEqual(['Халат «Классика»', 'Халат медецинский «Айболит»']);
    expect(await titles('медецинский')).toEqual(['Халат медецинский «Айболит»']);
  });

  it('имя модели без кавычек, совпавшее с раскупленным цветом: с большой буквы посреди названия', async () => {
    await product('Костюм Графит женский', [{ color: 'Графит', stock: 0 }, 'Белый'], { gender: 'female' });
    await product('Топ Мята', [{ color: 'Мятный', stock: 0 }, 'Белый'], { category: ['topy', 'Топы'] });
    await product('Халат медицинский графит', [{ color: 'Графит', stock: 0 }, 'Голубой']);
    await product('Графит халат', [{ color: 'Графит', stock: 0 }, 'Голубой']);
    await product('Халат Белый', [{ color: 'Белый', stock: 0 }, 'Голубой']);
    for (const q of ['костюм графит', 'графит женский', 'женский графит костюм', 'графит', 'rjcn.v uhfabn']) expect(await titles(q), q).toEqual(['Костюм Графит женский']);
    for (const q of ['топ мята', 'мята']) expect(await titles(q), q).toEqual(['Топ Мята']);
    // Строчными, первым словом и прилагательное — это цвет, а его нет
    for (const q of ['халат графит', 'графитовый костюм', 'мятный топ', 'белый халат']) expect(await titles(q), q).toEqual([]);
    await older(await product('Костюм «Сталь»', ['Графит']));
    expect(await titles('костюм графит')).toEqual(['Костюм «Сталь»', 'Костюм Графит женский']);
  });

  it('«Возможно, вы искали…» не меняет короткое слово на чужое', async () => {
    await product('Халат мед. жен. «Ирис» на пуговицах', ['Белый']);
    expect(await list('халат без пуговиц')).toMatchObject({ total: 0, didYouMean: null });
  });

  it('артикул с пробелом — и вместе с «арт.»', async () => {
    for (const [i, externalId] of ['CK 900', 'MT 1101', 'КХ 12', 'А 15/2'].entries()) {
      await product(`Костюм «Номер ${i + 1}»`, ['Белый'], { externalId });
      for (const q of [externalId, `арт. ${externalId}`, `арт ${externalId}`, `артикул ${externalId}`, `Артикул: ${externalId}`]) expect(await titles(q), q).toEqual([`Костюм «Номер ${i + 1}»`]);
    }
    await product('Халат «Арт Деко 48»', [{ color: 'Белый', size: 'S' }]);
    for (const q of ['арт деко 48', 'халат арт деко 48']) expect(await titles(q), q).toEqual(['Халат «Арт Деко 48»']);
  });

  it('подсказки ищут так же и показывают найденный цвет; недописанное слово', async () => {
    await product('Халат «Классика»', [{ color: 'Бирюзовый', price: 2000 }, { color: 'Белый', price: 4000 }]);
    await product('Халат «Море»', ['Бирюзовый']);
    for (const q of ['белый халат', 'белы', 'белый хал', ',tksq [fkfn']) expect(await hints(q), q).toMatchObject([{ title: 'Халат «Классика»', color: 'Белый', price: 400000 }]);
  });

  it('цвета нет в наличии — запрос в журнале пустых, подмену цвета не предлагаем', async () => {
    await product('Халат «Море»', ['Бирюзовый', { color: 'Красный', stock: 0 }]);
    const empty = await list('красный халат');
    expect([empty.total, empty.didYouMean]).toEqual([0, null]);
    expect((await prisma.searchEmptyQuery.findMany()).map((r) => r.query)).toEqual(['красный халат']);
    // Нашлось, но отсеял фильтр — не пустой запрос
    await list('бирюзовый халат', { size: 'XXL' });
    expect(await prisma.searchEmptyQuery.count()).toBe(1);
  });
});
