/**
 * Три образца выгрузок, похожих на настоящие: интернет-магазин на готовой платформе, 1С и таблица из Excel. Настоящих
 * фидов поставщиков в репозитории нет; когда появятся, их достаточно прогнать тем же validateRows (scripts/check-feed.ts).
 */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Русский текст в windows-1251: так пишут русский Excel и 1С */
export function win1251(text: string): Buffer {
  const map = new Map<string, number>();
  const dec = new TextDecoder('windows-1251');
  for (let i = 128; i < 256; i++) map.set(dec.decode(Uint8Array.of(i)), i);
  return Buffer.from([...text].map((c) => (c.charCodeAt(0) < 128 ? c.charCodeAt(0) : (map.get(c) ?? 63))));
}

const offer = (id: string, attrs: string, tags: Record<string, string | number>, params: [string, string][] = [], extra = '') =>
  `<offer id="${id}" ${attrs}>${Object.entries(tags).map(([k, v]) => `<${k}>${typeof v === 'string' ? esc(v) : v}</${k}>`).join('')}${params.map(([n, v]) => `<param name="${esc(n)}">${esc(v)}</param>`).join('')}${extra}</offer>`;

/** Магазин на платформе: дерево категорий, цвет и размер в параметрах, вместо остатка — available */
export function shopFeed(): Buffer {
  const cats = [
    [1, 0, 'Медицинская одежда'], [2, 1, 'Женщинам'], [3, 1, 'Мужчинам'], [10, 2, 'Медицинские костюмы'], [11, 2, 'Халаты медицинские'], [12, 2, 'Топы и блузы'],
    [13, 3, 'Хирургические костюмы'], [14, 3, 'Брюки'], [15, 1, 'Медицинская обувь'], [16, 15, 'Сабо'], [17, 1, 'Шапочки'], [18, 0, 'Распродажа'], [19, 0, 'Подарочные сертификаты'],
  ] as const;
  const models: [string, number, string, string, string[], string[], string][] = [
    ['Костюм медицинский женский «Лайт»', 10, 'Женский', 'Medline', ['Темно-синий', 'пыльная роза', 'Мята', 'Чёрный'], ['42', '44', '46', '48', '50', '52', '54', '56'], '164-170'],
    ['Костюм хирургический «Доктор»', 13, 'Мужской', 'Medline', ['navy', 'Серый меланж', 'Бордо'], ['46-48', '50-52', '54-56'], '170-176'],
    ['Халат «Классика»', 11, 'Женский', 'Medline', ['Белый', 'белый/синий кант'], ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL'], '158-164'],
    ['Блуза «Прима»', 12, 'Женский', 'Medline', ['Бирюза', 'Лавандовый', 'фуксия'], ['42', '44', '46', '48'], ''],
    ['Брюки «Комфорт» на резинке', 14, 'Мужской', 'Medline', ['Графитовый', 'Хаки'], ['44', '46', '48', '50', '52'], 'рост 176'],
    ['Сабо «Воздух»', 16, 'Унисекс', 'Crocs Work', ['Белый', 'Небесно-голубой'], ['36', '37', '38', '39', '40', '41', '42', '43'], ''],
    ['Шапочка хирурга', 17, 'Унисекс', '', ['Молочный', 'Изумруд'], [''], ''],
    ['Скраб-топ «Флекс» со скидкой', 18, 'Женский', 'Medline', ['Персиковый', 'Кэмел'], ['S', 'M', 'L'], '170-176'],
  ];
  const offers = models.flatMap(([name, cat, gender, vendor, colors, sizes, height], m) =>
    colors.flatMap((color, c) =>
      sizes.map((size, i) =>
        offer(`${1000 + m * 100 + c * 20 + i}`, `group_id="${500 + m}" available="${(i + c) % 5 ? 'true' : 'false'}"`,
          { url: 'https://shop.example/p', price: 2990 + m * 100, oldprice: i % 3 ? 3990 : 2990, currencyId: 'RUR', categoryId: cat, picture: `https://shop.example/${m}-${c}.jpg`, name, vendor, vendorCode: `ML-${m}`, description: `<p>Ткань &nbsp;«Стрейч»: 72% полиэстер</p><ul><li>${name}</li></ul>` },
          [['Цвет', color], ...(size ? [['Размер', size] as [string, string]] : []), ...(height ? [['Рост', height] as [string, string]] : []), ['Пол', gender], ['Состав', '72% полиэстер, 21% вискоза, 7% спандекс'], ['Рост модели', '175 см'], ['Размер на модели', '44'], ['Страна', 'Россия']]))));
  offers.push(offer('9001', 'available="true"', { price: 3000, categoryId: 19, name: 'Подарочный сертификат на 3000 ₽', vendor: 'Medline' }));
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE yml_catalog SYSTEM "shops.dtd"><yml_catalog date="2026-12-29 06:00"><shop><name>Medline</name><currencies><currency id="RUR" rate="1"/></currencies>` +
      `<categories>${cats.map(([id, parent, name]) => `<category id="${id}"${parent ? ` parentId="${parent}"` : ''}>${name}</category>`).join('')}</categories><offers>${offers.join('')}</offers></shop></yml_catalog>`,
  );
}

/** 1С: windows-1251, характеристика вещи в скобках названия, остатки по складам, параметров почти нет */
export function oneCFeed(): Buffer {
  const cats = [[1, 'Номенклатура'], [2, 'Костюмы'], [3, 'Халаты'], [4, 'Обувь профессиональная'], [5, 'Прочее']] as const;
  const models: [string, number, string[], string[], string[]][] = [
    ['Костюм мед. жен. Элегия', 2, ['синий', 'т.-синий', 'мятный'], ['44', '46', '48', '50', '52'], ['158-164', '170-176']],
    ['Халат муж. Практик', 3, ['белый', 'голубой'], ['96-100', '104-108', '112-116', '120-124'], ['170-176', '182-188']],
    ['Туфли мед. Анатомия', 4, ['белый', 'черный'], ['36', '37', '38', '39', '40', '41'], ['']],
    ['Фартук процедурный', 5, ['белый', 'зелёный'], ['б/р'], ['']],
  ];
  const offers = models.flatMap(([name, cat, colors, sizes, heights], m) =>
    colors.flatMap((color, c) => sizes.flatMap((size, s) => heights.map((h, k) =>
      offer(`УТ-${String(m * 1000 + c * 100 + s * 10 + k).padStart(8, '0')}`, '', { price: `${1850 + m * 300}.00`, currencyId: 'RUB', categoryId: cat, vendorCode: `А-${100 + m}`, name: `${name} (${color}, ${[size, h].filter(Boolean).join('/')})`, vendor: 'ИП Кузнецова' }, [],
        `<outlets><outlet id="1" instock="${(s + k) % 4}"/><outlet id="2" instock="${c}"/></outlets>`)))));
  offers.push(offer('УТ-00009999', '', { price: 0, categoryId: 5, vendorCode: 'УСЛ', name: 'Услуга: нанесение логотипа', vendor: 'ИП Кузнецова' }, [], '<outlets><outlet id="1" instock="0"/></outlets>'));
  return win1251(
    `<?xml version="1.0" encoding="windows-1251"?><yml_catalog date="2026-12-29 21:40:11"><shop><name>Кузнецова</name><categories>${cats.map(([id, n]) => `<category id="${id}"${id > 1 ? ' parentId="1"' : ''}>${n}</category>`).join('')}</categories><offers>${offers.join('')}</offers></shop></yml_catalog>`,
  );
}

/** Прайс из русского Excel: CSV в windows-1251 через «;», шапка над таблицей, свои названия колонок */
export function excelCsv(): Buffer {
  const head = ['Артикул', 'Наименование', 'Торговая марка', 'Группа', 'Пол', 'Код', 'Размер', 'Рост', 'Цвет', 'Розничная цена', 'Цена до скидки', 'Свободный остаток', 'Вес, кг', 'Ссылки на фото'];
  const models: [string, string, string, string, string[], string[], string[]][] = [
    ['КХ-1', 'Костюм хирурга универсальный', 'Костюмы хирургические', 'Унисекс', ['Зеленый', 'Синий'], ['44-46', '48-50', '52-54', '56-58'], ['3-4', '5-6']],
    ['ХМ-2', 'Халат медицинский на кнопках', 'Халаты', 'жен.', ['Белый', 'Розовый', 'Сирень'], ['44', '46', '48', '50', '52', '54'], ['рост 164', 'рост 170']],
    ['БР-3', 'Брюки медицинские прямые', 'Низ', 'жен.', ['Белый', 'Синий', 'Антрацит'], ['S', 'M', 'L', 'XL', 'XXL'], ['']],
    ['КО-4', 'Колпак медицинский', 'Аксессуары и головные уборы', '', ['Белый', 'Голубой'], ['56-58', 'единый'], ['']],
    ['ЖЛ-5', 'Жилет утеплённый для скорой помощи', 'Верхняя одежда', 'муж', ['т.синий', 'красный'], ['48', '50', '52', '54', '56'], ['176-182']],
  ];
  const rows = models.flatMap(([art, name, group, gender, colors, sizes, heights], m) =>
    colors.flatMap((color, c) => sizes.flatMap((size, s) => heights.map((h, k) =>
      [art, name, 'Спецмед', group, gender, `${art}-${c}${s}${k}`, size, h, color, `${1 + m} 490,00 руб.`, '', s % 4 === 3 ? 'нет' : `${s * 3 + 1},000`, '0,45', `https://example.ru/${art}-1.jpg, https://example.ru/${art}-2.jpg`]))));
  rows.push(['ХМ-2', 'Халат медицинский на кнопках', 'Спецмед', 'Халаты', 'жен.', 'ХМ-2-999', '48', 'рост 170', 'леопард', '2 490,00 руб.', '', '4', '0,45', '']);
  rows.push(['ХМ-2', 'Халат медицинский на кнопках', 'Спецмед', 'Халаты', 'жен.', 'ХМ-2-998', '48', 'рост 170', 'Белый', 'по запросу', '', '4', '0,45', '']);
  const cell = (s: string) => (/[;"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return win1251([['Прайс-лист «Спецмед» от 29.12.2026'], [], head, ...rows].map((r) => r.map(cell).join(';')).join('\r\n'));
}
