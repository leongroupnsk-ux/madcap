import { DEFAULT_CAPSULE_WEIGHTS, DEFAULT_PLACES, heightGap, heightLabelsNear, isNearHeight, sizeForSlot, type CapsuleSlotId } from '@aesculap/shared';
import { describe, expect, it } from 'vitest';
import { isBody, looks, notesOf, put, reasons, refill, type Ask, type Buyer, type Cand, type Pools } from '../src/me/capsule-engine';

const FAMILY: Record<string, string> = { Белый: 'neutral-light', Молочный: 'neutral-light', Графит: 'neutral-dark', Лаванда: 'purple', Мятный: 'teal', Бирюзовый: 'teal', Синий: 'blue', Терракота: 'warm' };
const MINE = 'моя специальность';
type Extra = Partial<Cand> & { mine?: boolean; other?: boolean };
const cand = (slot: CapsuleSlotId, title: string, colorName: string, rub: number, { mine, other, ...x }: Extra = {}): Cand => ({
  productId: title, variantId: `${title}/${colorName}`, slot, title, colorId: colorName, colorName, colorHex: '#000', family: FAMILY[colorName], price: rub * 100, size: 'M', heightRange: '170–176',
  specialtyIds: mine ? [MINE] : other ? ['другая'] : [], antibacterial: false, washing: null, gap: 0, steps: 0, ...x,
});
const pools = (list: Cand[]): Pools => {
  const out: Pools = new Map();
  for (const c of list) out.set(c.slot, [...(out.get(c.slot) ?? []), c]);
  return out;
};
const ask = (o: Partial<Ask> = {}): Ask => ({ places: [...DEFAULT_PLACES], palette: [], specialtyIds: new Set([MINE]), weights: DEFAULT_CAPSULE_WEIGHTS, budget: null, ...o });
const titles = (l: { items: Cand[] }) => l.items.map((c) => c.title);
const total = (l: { items: Cand[] }) => l.items.reduce((s, c) => s + c.price, 0) / 100;
const wear = (l: { items: Cand[] }) => l.items.filter((c) => isBody(c.slot)).map((c) => c.variantId).sort().join('+');

describe('рост и размер', () => {
  it('границы ростовки входят в неё, соседняя — до 6 см, вне сетки — дальше', () => {
    expect([heightGap('164–170', 170), heightGap('170–176', 170), heightGap('170–176', 167), heightGap('158–164', 167), heightGap(null, 167), heightGap('170–182', 180)]).toEqual([0, 0, 3, -3, 0, 0]);
    expect([isNearHeight(3, 167), isNearHeight(9, 167), isNearHeight(-6, 170), isNearHeight(-8, 184)]).toEqual([true, false, true, false]);
    // Ниже и выше сетки почти не шьют: длинное подшивают, сильно короткое не предлагаем
    expect([isNearHeight(8, 150), isNearHeight(-7, 195), isNearHeight(-17, 205)]).toEqual([true, true, false]);
    expect(heightLabelsNear(167)).toEqual(expect.arrayContaining(['158–164', '164–170', '170–176', '164–176']));
    expect(heightLabelsNear(167)).not.toContain('176–182');
  });
  it('костюм — по большему размеру, обувь без размера не ищем, шапочке размер не нужен', () => {
    const p = { sizeTop: 'S', sizeBottom: 'L', sizeShoes: null };
    expect(sizeForSlot(p, 'suit')).toEqual({ size: 'L', larger: true, steps: 2 });
    expect(sizeForSlot(p, 'pants')).toEqual({ size: 'L' });
    expect(sizeForSlot(p, 'shoes')).toEqual({ size: null, unknown: true });
    expect(sizeForSlot(p, 'headwear')).toEqual({ size: null });
    expect(sizeForSlot({ sizeTop: 'M' }, 'suit')).toEqual({ size: 'M' });
  });
});

describe('варианты капсулы', () => {
  it('каталог только из костюмов и халатов даёт капсулу: костюм закрывает верх и низ', () => {
    const r = looks(pools([cand('suit', 'Костюм А', 'Белый', 4000), cand('suit', 'Костюм Б', 'Синий', 4200), cand('gown', 'Халат', 'Белый', 3000)]), ask());
    expect(r.map(titles)).toEqual([['Костюм А', 'Халат'], ['Костюм Б', 'Халат']]);
  });

  it('платье не ставится вместе с топом, бейдж не занимает место шапочки', () => {
    const goods = pools([cand('dress', 'Платье', 'Белый', 3000, { mine: true }), cand('top', 'Топ', 'Белый', 2000), cand('pants', 'Брюки', 'Белый', 2000), cand('headwear', 'Шапочка', 'Белый', 400), cand('accessory', 'Бейдж', 'Белый', 300)]);
    const r = looks(goods, ask({ places: [...DEFAULT_PLACES, 'headwear'] }));
    for (const l of r) {
      const slots = l.items.map((c) => c.slot);
      expect(slots.includes('dress') && (slots.includes('top') || slots.includes('pants'))).toBe(false);
      expect(slots).toEqual(expect.arrayContaining(['headwear', 'accessory']));
    }
    expect(r.map(wear)).toEqual(['Платье/Белый', 'Брюки/Белый+Топ/Белый']);
  });

  it('три варианта разные: сначала другие модели в другом цвете, а не одна модель трёх цветов', () => {
    const goods = pools([
      ...['Синий', 'Графит', 'Мятный'].flatMap((c) => [cand('top', 'Топ Уют', c, 4000, { mine: true }), cand('pants', 'Брюки Уют', c, 4000, { mine: true })]),
      cand('top', 'Топ Аврора', 'Лаванда', 3000), cand('pants', 'Брюки Аврора', 'Лаванда', 3000), cand('suit', 'Костюм', 'Белый', 4000),
    ]);
    const r = looks(goods, ask());
    expect(new Set(r.map(wear)).size).toBe(3);
    expect(new Set(r.flatMap(titles)).size).toBe(5);
    // Весь выбор — одна модель: тогда варианты отличаются цветом
    const one = looks(pools(['Синий', 'Графит', 'Мятный', 'Белый'].flatMap((c) => [cand('top', 'Топ', c, 4000), cand('pants', 'Брюки', c, 4000)])), ask());
    expect(new Set(one.map(wear)).size).toBe(3);
  });

  it('дресс-код одного цвета: варианты отличаются моделями и не совпадают после укладки в бюджет', () => {
    const goods = pools([
      cand('suit', 'Костюм дорогой', 'Белый', 7000, { mine: true }), cand('suit', 'Костюм простой', 'Белый', 4000),
      cand('top', 'Топ', 'Белый', 5000), cand('top', 'Футболка', 'Белый', 2000), cand('pants', 'Брюки', 'Белый', 2500), cand('gown', 'Халат', 'Белый', 3500),
    ]);
    const r = looks(goods, ask({ budget: 8_000_00 }));
    expect(r.length).toBe(3);
    expect(new Set(r.map(wear)).size).toBe(3);
    for (const l of r) expect(total(l)).toBeLessThanOrEqual(8000);
    expect(looks(pools([cand('suit', 'Костюм', 'Белый', 4000)]), ask())).toHaveLength(1);
  });

  it('когда все варианты — костюмы, последний — пара, если она не хуже по посадке', () => {
    const goods = pools([...['Белый', 'Синий', 'Мятный'].map((c) => cand('suit', `Костюм ${c}`, c, 4000, { mine: true })), cand('top', 'Топ', 'Графит', 2000), cand('pants', 'Брюки', 'Графит', 2000)]);
    expect(looks(goods, ask()).map((l) => l.items.length)).toEqual([1, 1, 2]);
    const long = pools([...goods.get('suit')!, cand('top', 'Топ', 'Графит', 2000, { gap: 3 }), cand('pants', 'Брюки', 'Графит', 2000)]);
    expect(looks(long, ask({ budget: null }))[0].items[0].slot).toBe('suit');
  });

  it('чужой размер хуже брюк чуть длиннее; соседняя ростовка — только если точной нет', () => {
    const goods = pools([cand('suit', 'Костюм L', 'Белый', 4000, { mine: true, steps: 2, size: 'L' }), cand('top', 'Топ S', 'Синий', 3000, { size: 'S' }), cand('pants', 'Брюки L', 'Синий', 3000, { size: 'L', gap: 2 })]);
    expect(titles(looks(goods, ask())[0])).toEqual(['Топ S', 'Брюки L']);
    const gowns = pools([cand('gown', 'Соседний', 'Белый', 3000, { mine: true, gap: 3 }), cand('gown', 'Точный', 'Синий', 3000, { other: true })]);
    expect(looks(gowns, ask())[0].items.map((c) => c.title)).toEqual(['Точный']);
    expect(looks(pools([gowns.get('gown')![0]]), ask())[0].items.map((c) => c.title)).toEqual(['Соседний']);
  });

  it('разные цвета верха и низа — только с нейтральным низом', () => {
    const goods = pools([cand('top', 'Блуза', 'Мятный', 3000), cand('pants', 'Лаванда', 'Лаванда', 2000, { mine: true }), cand('pants', 'Графит', 'Графит', 2500)]);
    expect(looks(goods, ask()).map(titles)[0]).toEqual(['Блуза', 'Графит']);
    expect(looks(pools([goods.get('top')![0], goods.get('pants')![0]]), ask()).map(titles)[0]).toEqual(['Блуза', 'Лаванда']);
  });
});

describe('бюджет', () => {
  // Примеры проверяющего по демо-каталогу: раньше вещи ухудшались зря
  it('сначала решаем, какие места помещаются, и не меняем костюм ради того, что всё равно не войдёт', () => {
    const goods = pools([
      cand('suit', 'Хирург', 'Бирюзовый', 4590, { mine: true }), cand('suit', 'Аврора', 'Бирюзовый', 3890, { other: true }),
      cand('gown', 'Халат', 'Белый', 3490), cand('shoes', 'Сабо', 'Белый', 3990, { mine: true }), cand('accessory', 'Бейдж', 'Синий', 490),
    ]);
    const [l] = looks(goods, ask({ budget: 10_000_00 }));
    expect(titles(l)).toEqual(['Хирург', 'Халат', 'Бейдж']);
    expect(l.budgetGaps).toEqual(['shoes']);
  });
  it('первым идёт вариант по карману, а не самый нарядный', () => {
    const goods = pools([cand('top', 'Топ Уют', 'Синий', 4590, { mine: true }), cand('pants', 'Брюки Уют', 'Синий', 4230, { mine: true }), cand('suit', 'Аврора', 'Лаванда', 3890, { other: true })]);
    expect(looks(goods, ask({ budget: 5_000_00 })).map(titles)).toEqual([['Аврора'], ['Топ Уют', 'Брюки Уют']]);
  });
  it('брюки другого нейтрального цвета — когда свои не по карману или не по росту; при равных выигрывает один цвет', () => {
    const top = cand('top', 'Топ', 'Синий', 2000);
    const grey = cand('pants', 'Графит', 'Графит', 1500, { mine: true });
    const first = (list: Cand[], o: Partial<Ask> = {}) => titles(looks(pools([top, ...list]), ask(o))[0]);
    expect(first([cand('pants', 'Синие', 'Синий', 4000), grey], { budget: 5_000_00 })).toEqual(['Топ', 'Графит']);
    expect(first([cand('pants', 'Синие', 'Синий', 2000, { gap: 4 }), grey])).toEqual(['Топ', 'Графит']);
    expect(first([cand('pants', 'Синие', 'Синий', 2000), grey])).toEqual(['Топ', 'Синие']);
    // Экономия ради халата не превращает одноцветную пару в разноцветную, а яркие брюки другого цвета не предлагаем вовсе
    expect(first([cand('pants', 'Синие', 'Синий', 2500), grey, cand('gown', 'Халат', 'Белый', 1500)], { budget: 5_000_00 })).toEqual(['Топ', 'Синие']);
    expect(looks(pools([top, cand('pants', 'Синие', 'Синий', 4000), cand('pants', 'Рыжие', 'Терракота', 1000)]), ask({ budget: 5_000_00 })).map(titles)).toEqual([['Топ', 'Синие']]);
  });
  it('из двух равных топов — тот, что длиннее, как бы ни назывались товары', () => {
    for (const [long, short] of [['А', 'Я'], ['Я', 'А']]) {
      const goods = pools([cand('top', long, 'Белый', 2000, { gap: 3 }), cand('top', short, 'Белый', 2000, { gap: -3 }), cand('pants', 'Брюки', 'Белый', 2000)]);
      expect(titles(looks(goods, ask())[0])).toEqual([long, 'Брюки']);
    }
  });
  it('дешёвый топ соседней ростовки не вытесняет недорогой точный', () => {
    const tops = [1, 2, 3].map((i) => cand('top', `Дорогой ${i}`, 'Белый', 4000 + i * 100, { mine: true }));
    const goods = pools([...tops, cand('top', 'Точный', 'Белый', 1500), cand('top', 'Короткий', 'Белый', 1400, { gap: -6 }), cand('pants', 'Брюки', 'Белый', 2000)]);
    expect(titles(looks(goods, ask({ budget: 5_000_00 }))[0])).toEqual(['Точный', 'Брюки']);
  });

  it('ради халата берём вещи попроще, ради бейджа — нет; дороже бюджета — остаются верх и низ', () => {
    const goods = pools([cand('suit', 'Свой', 'Белый', 5000, { mine: true }), cand('suit', 'Чужой', 'Белый', 3000, { other: true }), cand('gown', 'Халат', 'Белый', 3000), cand('accessory', 'Бейдж', 'Белый', 500)]);
    expect(titles(looks(goods, ask({ budget: 6_500_00 }))[0])).toEqual(['Чужой', 'Халат', 'Бейдж']);
    expect(titles(looks(pools([...goods.get('suit')!, goods.get('accessory')![0]]), ask({ budget: 5_200_00 }))[0])).toEqual(['Свой']);
    const poor = looks(goods, ask({ budget: 2_000_00 }))[0];
    expect(titles(poor)).toEqual(['Чужой']);
    expect(poor.budgetGaps).toEqual(['gown', 'accessory']);
  });
});

describe('выбор покупателя', () => {
  const goods = pools([
    cand('suit', 'Костюм', 'Белый', 4000, { mine: true }), cand('top', 'Топ белый', 'Белый', 2000), cand('top', 'Топ синий', 'Синий', 2000), cand('pants', 'Брюки белые', 'Белый', 2000), cand('pants', 'Брюки синие', 'Синий', 2000),
    cand('gown', 'Халат 1', 'Белый', 3000, { mine: true }), cand('gown', 'Халат 2', 'Белый', 3000),
  ]);
  const one = (title: string) => [...goods.values()].flat().find((c) => c.title === title)!;

  it('закреплённая вещь остаётся, вариант собирается вокруг неё, остальные отличаются', () => {
    const r = looks(goods, ask(), new Map([[2, [one('Топ синий')]], [3, [one('Халат 2')]]]));
    expect(titles(r[1])).toEqual(expect.arrayContaining(['Топ синий', 'Брюки синие']));
    expect(titles(r[2])).toContain('Халат 2');
    expect(new Set(r.map(wear)).size).toBe(3);
  });
  it('закреплённый халат занимает часть бюджета, и костюм выбирается на остаток', () => {
    const list = pools([cand('suit', 'Дорогой', 'Белый', 4500, { mine: true }), cand('suit', 'Простой', 'Синий', 1900), cand('gown', 'Халат', 'Белый', 3000)]);
    expect(titles(looks(list, ask({ budget: 5_000_00 }), new Map([[1, list.get('gown')!]]))[0])).toEqual(['Простой', 'Халат']);
  });
  it('вариантов стало меньше — вариант помнит номер, под которым его закрепили', () => {
    const list = pools([cand('suit', 'Костюм А', 'Белый', 4000), cand('suit', 'Костюм Б', 'Синий', 4000)]);
    const r = looks(list, ask(), new Map([[3, [list.get('suit')![1]]]]));
    expect(r.map((l) => [l.no, ...titles(l)])).toEqual([[1, 'Костюм А'], [3, 'Костюм Б']]);
  });
  it('костюм встаёт вместо топа и брюк; топ — вместо костюма, и брюки подбираются к нему', () => {
    const a = put(goods, ask(), [one('Топ синий'), one('Брюки синие'), one('Халат 1')], one('Костюм'));
    expect(a.items.map((c) => c.title)).toEqual(['Халат 1', 'Костюм']);
    expect(a.removed.map((c) => c.title)).toEqual(['Топ синий', 'Брюки синие']);
    const b = put(goods, ask({ budget: 1_000_00 }), [one('Костюм'), one('Халат 1')], one('Топ синий'));
    expect(b.items.map((c) => c.title)).toEqual(['Халат 1', 'Топ синий', 'Брюки синие']);
    expect(b.filled.map((c) => c.title)).toEqual(['Брюки синие']);
    // Замена халата не трогает верх и низ и не добавляет ничего своего
    expect(put(goods, ask(), [one('Топ синий'), one('Халат 1')], one('Халат 2')).items.map((c) => c.title)).toEqual(['Топ синий', 'Халат 2']);
  });
  it('замена закончившейся вещи: другая модель, остальное на месте', () => {
    expect(refill(goods, ask(), [one('Костюм')], ['gown'], 'Халат 1/Белый').map((c) => c.title)).toEqual(['Халат 2']);
    expect(refill(goods, ask(), [one('Топ синий'), one('Халат 1')], ['pants']).map((c) => c.title)).toEqual(['Брюки синие']);
    expect(refill(pools([one('Костюм')]), ask(), [], ['top', 'pants'], 'Костюм/Белый')).toEqual([]);
  });
  it('«Подобрать заново» предпочитает другие вещи, но не хуже подходящие', () => {
    const [first] = looks(goods, ask());
    const again = looks(goods, ask({ seen: new Set(titles(first)) }))[0];
    expect(titles(first)).toContain('Халат 1');
    expect(titles(again)).toContain('Халат 1'); // «Халат 2» слабее на 2,5 балла — ради новизны не меняем
    const equal = pools([cand('gown', 'А', 'Белый', 3000), cand('gown', 'Б', 'Белый', 3000)]);
    expect(titles(looks(equal, ask())[0])).toEqual(['А']);
    expect(titles(looks(equal, ask({ seen: new Set(['А']) }))[0])).toEqual(['Б']);
  });
});

describe('объяснения', () => {
  const buyer: Buyer = { heightCm: 172, sizeTop: 'M', sizeBottom: 'M', sizeShoes: null, colorType: 'summer', dressColorIds: [], specialties: [{ id: MINE, name: 'Хирург' }] };
  const fits = (a: string, b: string | null) => a === b;
  it('о палитре, обработке и специальности — только про те вещи, для которых это правда', () => {
    const warm = reasons([cand('suit', 'К', 'Терракота', 4000)], buyer, null).join(' | ');
    expect(warm).not.toMatch(/палитр|цветотип|антибакт|Хирург|бюджет/i);
    const mix = reasons([cand('top', 'Т', 'Лаванда', 2000, { antibacterial: true, washing: 60, mine: true }), cand('pants', 'Б', 'Лаванда', 2000), cand('gown', 'Х', 'Терракота', 3000)], buyer, 10_000_00);
    expect(mix).toEqual(['Топ и брюки — в одном цвете: лаванда, халат — терракота', 'Верх и низ — из палитры вашего цветотипа: Лето', 'С антибактериальной обработкой: топ', 'Можно стирать при 60°: топ', 'Для специальности «Хирург»: топ', `В бюджете до ${(10000).toLocaleString('ru-RU')} ₽`]);
    expect(reasons([cand('top', 'Т', 'Лаванда', 1), cand('pants', 'Б', 'Белый', 1)], buyer, null).join()).not.toMatch(/в одном цвете/);
  });
  it('цвет клиники — только если в нём и верх, и низ', () => {
    const p = { ...buyer, colorType: null, dressColorIds: ['Белый'] };
    expect(reasons([cand('suit', 'К', 'Белый', 1)], p, null).join()).toMatch(/задаёт клиника/);
    expect(reasons([cand('top', 'Т', 'Белый', 1), cand('pants', 'Б', 'Синий', 1)], p, null).join()).not.toMatch(/клиника/);
  });
  it('пометки у вещи: соседняя ростовка, больший размер, другой размер', () => {
    expect(notesOf(cand('pants', 'Б', 'Белый', 1, { gap: 3 }), buyer, fits)).toEqual(['Соседняя ростовка: длиннее на 3 см, можно подшить']);
    expect(notesOf(cand('pants', 'Б', 'Белый', 1, { gap: -3 }), buyer, fits)).toEqual(['Соседняя ростовка: короче на 3 см']);
    expect(notesOf(cand('suit', 'К', 'Белый', 1, { size: 'L' }), { ...buyer, sizeBottom: 'L' }, fits)).toEqual(['Размер взят по большему: верх M, низ L']);
    expect(notesOf(cand('top', 'Т', 'Белый', 1, { size: 'XL' }), buyer, fits)).toEqual(['Размер XL, а по анкете — M']);
    expect(notesOf(cand('pants', 'Б', 'Белый', 1, { heightRange: null }), { ...buyer, heightCm: 150 }, fits)).toEqual(['Ростовка не указана — уточните длину']);
  });
});
