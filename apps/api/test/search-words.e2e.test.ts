import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COLORS, SPECIALTIES } from '../prisma/dictionaries';
import { PrismaService } from '../src/common/prisma.service';
import { Matcher } from '../src/import/match';
import { COLOR_WORDS, articleKey, colorFixes, colorsOf, joinShades, specialtiesOf, wordForms } from '../src/storefront/search-text';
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
  async function product(title: string, variants: (string | V)[], opts: { category?: [string, string]; brand?: string; specialties?: string[]; externalId?: string } = {}) {
    const [slug, name] = opts.category ?? (/халат/i.test(title) ? ['halaty', 'Халаты'] : /брюки|джоггеры/i.test(title) ? ['bryuki', 'Брюки'] : ['kostyumy', 'Костюмы']);
    const category = await prisma.category.upsert({ where: { slug }, update: {}, create: { slug, name } });
    const brandName = opts.brand ?? 'МедТекс';
    const brand = await prisma.brand.upsert({ where: { name: brandName }, update: {}, create: { name: brandName, slug: `brand-${n}` } });
    const colorId = new Map((await prisma.color.findMany()).map((c) => [c.name, c.id]));
    const specs = await prisma.specialty.findMany({ where: { name: { in: opts.specialties ?? [] } } });
    n += 1;
    return prisma.product.create({
      data: {
        supplierId, brandId: brand.id, categoryId: category.id, title, slug: `w-${n}`, gender: 'unisex', moderationStatus: 'published', publishedAt: new Date(Date.now() - n * 1000), externalId: opts.externalId,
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
  type Item = { title: string; color: string; price: number; sizes: string; images: (string | null)[] };
  const list = async (q: string, more: object = {}) => (await agent(app).get('/api/catalog/products').query({ q, ...more }).expect(200)).body as { total: number; didYouMean: string | null; items: Item[]; facets: { sizes: { value: string }[]; colors: { name: string }[]; price: { min: number; max: number } } };
  const titles = async (q: string, more: object = {}) => (await list(q, more)).items.map((i) => i.title);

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

  it('подсказки ищут так же и показывают найденный цвет; недописанное слово', async () => {
    await product('Халат «Классика»', [{ color: 'Бирюзовый', price: 2000 }, { color: 'Белый', price: 4000 }]);
    await product('Халат «Море»', ['Бирюзовый']);
    const hints = async (q: string) => (await agent(app).get('/api/catalog/suggest').query({ q }).expect(200)).body.products as { title: string; color: string; price: number }[];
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
