import { DEFAULT_SIZE_CHART, fitsHeight, fitsSize, heightLabels, heightsOf, sizeLabels, normalizeHeight, normalizeSize, ruSize, sizeRank, sizeSpan, sizesOf, normalizeVariant, sizeKind, isSizeList } from '@aesculap/shared';
import { describe, expect, it } from 'vitest';

describe('размеры и ростовки по справочнику', () => {
  it.each([
    ['48', 'L'], ['42', 'XS'], ['54', 'XXXL'], ['56', '4XL'], ['40', 'XXS'],
    ['48-50', 'L–XL'], ['48/50', 'L–XL'], ['48 – 50', 'L–XL'], ['44-50', 'S–XL'], ['50, 52', 'XL–XXL'],
    ['96-100', 'L–XL'], ['104', 'XXL'],
    ['l', 'L'], ['М', 'M'], ['ХL', 'XL'], ['2XL', 'XXL'], ['3XL', 'XXXL'], ['XXXXL', '4XL'], ['2xs', 'XXS'], ['S/M', 'S–M'],
    ['2-3XL', 'XXL–XXXL'], ['2/3XL', 'XXL–XXXL'], ['3-4 XL', 'XXXL–4XL'], ['2XL/3XL', 'XXL–XXXL'], ['L-XL', 'L–XL'], ['M/48', 'M'],
    ['L (48)', 'L'], ['48 (L)', 'L'], ['Размер: 48', 'L'], ['RU 48', 'L'], ['р-р 46', 'M'], ['Российский 50', 'XL'],
    ['ONE SIZE', 'единый'], ['универсальный', 'единый'], ['Без размера', 'единый'], ['б/р', 'единый'],
  ])('одежда: «%s» → %s', (raw, size) => expect(normalizeSize(raw)).toEqual({ size, height: null }));

  it.each([
    ['48/170-176', 'L', '170–176'], ['48-50/170-176', 'L–XL', '170–176'], ['L рост 170', 'L', '170–176'], ['96-100/158-164', 'L–XL', '158–164'],
    ['52 (182-188)', 'XXL', '182–188'], ['48 рост 3-4', 'L', '170–176'], ['M, 164-170 см', 'M', '164–170'], ['ONE SIZE / 170-176', 'единый', '170–176'],
    ['48/3-4', 'L', '170–176'], ['L/3-4', 'L', '170–176'], ['XL (5-6)', 'XL', '182–188'], ['46/176', 'M', '176–182'], ['170/96-100', 'L–XL', '170–176'],
    // Рост, грудь и бёдра или талия: размер — только по груди
    ['164-96-104', 'L', '164–170'], ['164-96-100', 'L', '164–170'], ['170-96-88', 'L', '170–176'],
  ])('размер вместе с ростом: «%s»', (raw, size, height) => expect(normalizeSize(raw)).toEqual({ size, height }));

  it.each(['', 'пятый', '36', '47', '48-пак', 'XXXXXXXXXXXXL', '999', 'A4', 'M/5', 'L 47', '96-104', '3-4'])('непонятный размер «%s» — на сопоставление', (raw) => expect(normalizeSize(raw)).toBeNull());

  it.each([
    ['38', '38'], ['38.5', '38,5'], ['38-39', '38–39'], ['EU 39', '38'], ['38 (24,5 см)', '38'], ['Размер 42', '42'],
    ['38-40', '38–40'], ['RU 38 / EU 39', '38'], ['38 (EU 39)', '38'], ['39 EU', '38'], ['EU 38-39', '37–38'], ['38 RU/39 EU', '38'],
  ])('обувь: «%s» → %s', (raw, size) => expect(normalizeSize(raw, { shoes: true })).toEqual({ size, height: null }));
  it.each(['24,5 см 17', '24,5 см', '24.5', 'M8/W10', 'US 8', '41 1/3', 'L', '36-41', '170'])('не размер обуви: «%s»', (raw) => expect(normalizeSize(raw, { shoes: true })).toBeNull());

  it.each([
    ['170-176', '170–176'], ['170–176', '170–176'], ['170/176', '170–176'], ['рост 170', '170–176'], ['170 см', '170–176'], ['172', '170–176'], ['164', '164–170'],
    ['158-170', '158–170'], ['170-182', '170–182'], ['167-173', '164–176'], ['3-4', '170–176'], ['1-2', '158–164'], ['Рост 5', '182–188'],
    ['182', '182–188'],
    // Ростовки шире анкеты остаются собой: «188–194», ставшая «182–188», слилась бы с соседней вещью
    ['188', '188–194'], ['194-200', '194–200'], ['152-158', '152–158'], ['182-194', '182–194'],
    ['до 170', '158–170'], ['от 176', '176–188'],
    ['', null], ['-', null], ['без роста', null], ['любой', null], ['высокий', undefined], ['176-170', undefined], ['48', undefined],
  ])('ростовка: «%s» → %s', (raw, height) => expect(normalizeHeight(raw)).toBe(height));

  it('таблица бренда главнее общей: у него 48 — это M', () => {
    const chart = { columns: ['Российский', 'Международный'], rows: [['44-46', 'S'], ['48', 'M'], ['50', 'L']] };
    expect(normalizeSize('48', { chart })?.size).toBe('M');
    expect(normalizeSize('46', { chart })?.size).toBe('S');
    // Чего в ней нет — по общей
    expect(normalizeSize('54', { chart })?.size).toBe('XXXL');
    // Общая таблица сайта и шкала не расходятся
    for (const [ru, int] of DEFAULT_SIZE_CHART.clothes.rows) expect(normalizeSize(ru)?.size, ru).toBe(int);
  });

  it('вещь подходит покупателю своего размера и роста, двойная — обоих', () => {
    expect([fitsSize('L', 'L'), fitsSize('L–XL', 'L'), fitsSize('L–XL', 'XL'), fitsSize('S–XL', 'M'), fitsSize('единый', 'S'), fitsSize('L', null)]).toEqual(Array(6).fill(true));
    expect([fitsSize('L–XL', 'M'), fitsSize('4XL', 'XXXL'), fitsSize('39', '38'), fitsSize('38–39', '37')]).toEqual(Array(4).fill(false));
    expect([fitsSize('38–39', '39'), fitsSize('38,5', '38'), fitsSize('38', '38')]).toEqual([true, true, true]);
    expect([fitsHeight('170–182', '176–182'), fitsHeight(null, '158–164'), fitsHeight('170–176', '170–176'), fitsHeight('170–176', null)]).toEqual([true, true, true, true]);
    expect(fitsHeight('170–182', '164–170')).toBe(false);
    expect(sizesOf('S–L')).toEqual(['S', 'M', 'L']);
    expect(sizesOf('38–39')).toEqual(['38', '39']);
    expect(sizesOf('единый')).toEqual(['единый']);
    expect(heightsOf('158–170')).toEqual(['158–164', '164–170']);
    expect([fitsSize('38–40', '39'), fitsSize('38–40', '41'), fitsHeight('188–194', '182–188'), fitsHeight('182–194', '182–188')]).toEqual([true, false, false, true]);
  });

  it('фильтр: по каждому показанному значению вещь находится', () => {
    for (const x of ['L', 'L–XL', 'S–XL', '4XL', '38', '38,5', '37,5–38', '38–39', '38–40', '56–58', '36–41', '57', '104', '110–116', 'единый']) for (const y of sizesOf(x)) expect(sizeLabels(y), `${x} по ${y}`).toContain(x);
    for (const x of ['170–176', '158–170', '182–194', '188–194', '152–158', '200–212']) for (const y of heightsOf(x)) expect(heightLabels(y), `${x} по ${y}`).toContain(x);
    expect([sizesOf('38–40'), sizesOf('56–58'), sizesOf('36–41')]).toEqual([['38', '39', '40'], ['56–58'], ['36–41']]);
  });

  it('детские вещи: число — рост ребёнка, а не взрослый размер', () => {
    const kids = sizeKind(null, 'Детский халат врача');
    expect(['104', '110-116', '128/134', 'единый'].map((x) => normalizeSize(x, kids)?.size)).toEqual(['104', '110–116', '128–134', 'единый']);
    expect(fitsSize('104', 'XXL')).toBe(false);
    expect(['Детский халат', 'Костюм для девочки', 'Халат врача детский', 'Костюм подростковый'].map((x) => sizeKind(null, x).kids)).toEqual([true, true, true, true]);
    expect([sizeKind('shoes', 'Сабо детские').kids, ...['Халат', 'Халат для детского врача', 'Костюм детского стоматолога', 'Топ для детской поликлиники', 'Халат детского кардиолога'].map((x) => sizeKind(null, x).kids)]).toEqual(Array(6).fill(false));
    // Российский размер в названии «детской» вещи — всё равно взрослый
    expect(normalizeSize('48', kids)?.size).toBe('L');
  });

  it('детская вещь или вещь для детского врача: решает форма слова', () => {
    const kids = (names: string[]) => names.filter((n) => sizeKind(null, n).kids);
    const child = ['Костюм для ребёнка', 'Халат ребенку', 'Халат детям', 'Халат школьный', 'Халат для школьника', 'Детский халат врача', 'Костюм детский врача', 'Костюм детский доктор с шапочкой', 'Халат детский врач', 'Костюм детский медсестра', 'Костюм детский педиатр', 'Комплект детской медицинской одежды', 'Детский докторский халат', 'Детский медсестринский костюм', 'Комплект «Мальчик»', 'Kids халат'];
    const adult = ['Халат для детского врача', 'Костюм детской медсестры', 'Форма для детских врачей', 'Халат для школьной медсестры', 'Халат «Детский врач»', 'Топ с детским принтом', 'Костюм, детские рисунки', 'Халат детского ортопеда', 'Костюм для медперсонала детских учреждений', 'Халат детской медицинской сестры', 'Форма детской городской поликлиники', 'Топ для детского сада', 'Халат «Детектив»', 'Костюм с деталями'];
    expect(kids(child)).toEqual(child);
    expect(kids(adult)).toEqual([]);
  });

  it('все размеры модели в одной ячейке — не размер вещи', () => {
    for (const x of ['42, 44, 46, 48', 'S, M, L', 'XS/S/M/L/XL', '44;46;48;50', 'S M L XL']) expect([normalizeSize(x), isSizeList(x)], x).toEqual([null, true]);
    // Спрашивают только о непонятом размере: двойной «48-50 (L-XL)» сюда не попадает
    for (const x of ['48/170-176', '48-50', '164-96-104', 'L', 'пятый', '']) expect(isSizeList(x), x).toBe(false);
    expect(normalizeSize('48-50 (L-XL)')).toEqual({ size: 'L–XL', height: null });
  });

  it('карточка с детскими размерами — детская и без слова в названии; размер обуви и обхват тут ни при чём', () => {
    expect([sizeKind(null, 'Халат', ['116']).kids, sizeKind(null, 'Халат', ['110–116', '122']).kids, sizeKind(null, 'Халат', ['L', 'S–M', 'единый']).kids]).toEqual([true, true, false]);
    expect([sizeKind('shoes', 'Сабо', ['38']).kids, sizeKind('accessory', 'Колпак', ['110']).kids]).toEqual([false, false]);
  });

  it('длинный мусор в ячейке не останавливает сервер', () => {
    const t = performance.now();
    for (const x of ['РОСТ'.repeat(50_000), '1' + '-'.repeat(200_000) + '1', 'X'.repeat(200_000), '('.repeat(200_000)]) for (const o of [{}, { shoes: true }, { accessory: true }]) normalizeVariant(x, x, o);
    expect(performance.now() - t).toBeLessThan(300);
  });

  it('порядок и запись на витрине', () => {
    expect(['XXL', '4XL', 'L–XL', 'S', 'L', '38', '36', 'XL'].sort((a, b) => sizeRank(a) - sizeRank(b))).toEqual(['S', 'L', 'L–XL', 'XL', 'XXL', '4XL', '36', '38']);
    expect([sizeSpan(['XL', 'S', 'M']), sizeSpan(['S', 'M']), sizeSpan(['S', 'L–XL']), sizeSpan(['L–XL']), sizeSpan(['единый'])]).toEqual(['S–XL', 'S, M', 'S–XL', 'L–XL', 'единый']);
    expect([ruSize('L'), ruSize('L–XL'), ruSize('38'), ruSize('единый')]).toEqual(['48', '48–50', null, null]);
  });
  it('аксессуары: число — обхват, а не размер одежды', () => {
    const o = { accessory: true };
    expect(['56-58', '56–58 см', '57', 'Размер 58', '36-40', 'M', 'единый', 'б/р'].map((x) => normalizeSize(x, o)?.size)).toEqual(['56–58', '56–58', '57', '58', '36–40', 'M', 'единый', 'единый']);
    expect([normalizeSize('58-56', o), normalizeSize('большой', o)]).toEqual([null, null]);
    expect([sizeKind('shoes'), sizeKind('accessory'), sizeKind(null)]).toEqual([{ shoes: true, accessory: false, kids: false }, { shoes: false, accessory: true, kids: false }, { shoes: false, accessory: false, kids: false }]);
  });

  it('вариант целиком: размер, рост и как их написал поставщик', () => {
    expect(normalizeVariant('48', '170-176')).toEqual({ size: 'L', heightRange: '170–176', supplierSize: '48 / 170-176' });
    expect(normalizeVariant('48/170-176', '')).toEqual({ size: 'L', heightRange: '170–176', supplierSize: '48/170-176' });
    // То же самое другими знаками — не «написание поставщика»
    expect(normalizeVariant('l', '170 - 176')).toEqual({ size: 'L', heightRange: '170–176', supplierSize: null });
    expect(normalizeVariant('единый', null)).toEqual({ size: 'единый', heightRange: null, supplierSize: null });
    expect([normalizeVariant('пятый', null), normalizeVariant('L', 'высокий')]).toEqual([{ error: 'size' }, { error: 'height' }]);
  });
});
