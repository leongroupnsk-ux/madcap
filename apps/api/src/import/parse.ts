import { cut } from '@aesculap/shared';
import { parse as parseCsvSync } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import { XMLParser } from 'fast-xml-parser';
import JSZip from 'jszip';
import type { Readable } from 'node:stream';

/** Каноническая строка импорта: одна строка = один вариант (SKU) товара. */
export type RawRow = Partial<Record<ColumnKey, string>> & { __row: number };
/** dataAt — на какой момент верны остатки, если фид об этом говорит */
export type Parsed = { rows: RawRow[]; dataAt?: Date };

export const COLUMNS = [
  { key: 'external_id', label: 'Артикул модели', hint: 'Общий для всех размеров и цветов одной модели', required: true },
  { key: 'title', label: 'Название', hint: 'Без размера и цвета', required: true },
  { key: 'brand', label: 'Бренд', hint: 'Новый бренд будет создан. Не указан — подставим название вашей компании', required: false },
  { key: 'category', label: 'Категория', hint: 'Как на сайте: Костюмы, Халаты, Топы, Брюки, Обувь…', required: true },
  { key: 'gender', label: 'Пол', hint: 'Женский / Мужской / Унисекс', required: false },
  { key: 'fabric', label: 'Состав ткани', hint: 'Например: 65% ПЭ · 35% хлопок', required: false },
  { key: 'treatment', label: 'Обработка', hint: 'Например: антибактериальная', required: false },
  { key: 'washing', label: 'Стирка', hint: 'Например: до 60° · 600+ циклов', required: false },
  { key: 'description', label: 'Описание', hint: '', required: false },
  { key: 'specialties', label: 'Специальности', hint: 'Через запятую: Хирург, Стоматолог-терапевт', required: false },
  { key: 'sku', label: 'SKU', hint: 'Уникальный код варианта', required: true },
  { key: 'size', label: 'Размер', hint: 'L, 48, 48-50 или 38 для обуви; без размера — «без размера»', required: true },
  { key: 'height_range', label: 'Ростовка', hint: 'Например: 170–176 или рост 170', required: false },
  { key: 'color', label: 'Цвет', hint: 'Из справочника: Белый, Графит, Бирюзовый…', required: true },
  { key: 'price', label: 'Цена, ₽', hint: '', required: true },
  { key: 'old_price', label: 'Старая цена, ₽', hint: 'Если есть скидка', required: false },
  { key: 'stock', label: 'Остаток, шт', hint: '', required: true },
  { key: 'weight_g', label: 'Вес, г', hint: 'Для СДЭК. Не указан — возьмём обычный для категории', required: false },
  { key: 'length_mm', label: 'Длина, мм', hint: 'Упаковка. Не указана — возьмём обычную для категории', required: false },
  { key: 'width_mm', label: 'Ширина, мм', hint: 'Упаковка. Не указана — возьмём обычную для категории', required: false },
  { key: 'height_mm', label: 'Высота, мм', hint: 'Упаковка. Не указана — возьмём обычную для категории', required: false },
  { key: 'photos', label: 'Фото (ссылки через |)', hint: 'Минимум 3, первое — главное', required: false },
] as const;
export type ColumnKey = (typeof COLUMNS)[number]['key'];

const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]/g, '');
const HEADER_MAP = new Map<string, ColumnKey>();
for (const c of COLUMNS) {
  HEADER_MAP.set(norm(c.key), c.key);
  HEADER_MAP.set(norm(c.label), c.key);
}
// Распространённые варианты заголовков
for (const [alias, key] of [
  ['артикул', 'external_id'], ['модель', 'external_id'], ['наименование', 'title'], ['производитель', 'brand'],
  ['цена', 'price'], ['старая цена', 'old_price'], ['остаток', 'stock'], ['количество', 'stock'], ['вес', 'weight_g'],
  ['рост', 'height_range'], ['рост, см', 'height_range'], ['фото', 'photos'], ['изображения', 'photos'], ['ссылки на фото', 'photos'], ['состав', 'fabric'], ['материал', 'fabric'],
  ['артикул товара', 'external_id'], ['код модели', 'external_id'], ['артикул варианта', 'sku'], ['код', 'sku'], ['штрихкод', 'sku'], ['номенклатура', 'title'],
  ['торговая марка', 'brand'], ['марка', 'brand'], ['группа', 'category'], ['раздел', 'category'], ['цена руб', 'price'], ['розничная цена', 'price'], ['цена до скидки', 'old_price'],
  ['остаток', 'stock'], ['остатки', 'stock'], ['кол-во', 'stock'], ['свободный остаток', 'stock'], ['в наличии', 'stock'], ['размер одежды', 'size'], ['расцветка', 'color'], ['вес, кг', 'weight_g'], ['масса', 'weight_g'],
] as const) HEADER_MAP.set(norm(alias), key);

export class ParseError extends Error {}

/** Уровни категории фида: «Одежда > Халаты > Женские». Здесь, а не в match.ts: этот файл поток разбора загружает один */
export const PATH = ' > ';

/** Строк товаров в одном файле или фиде */
export const MAX_ROWS = 10_000;
/** Запас на заголовок, пояснения над ним и пустые строки */
const SPARE_ROWS = 1_000;
const MAX_COLUMNS = 200;
/** XLSX — архив: 20 МБ файла могут развернуться в гигабайты */
const MAX_UNZIPPED = 100 * 1048576;
const MAX_DESCRIPTION = 20_000;

type Line = { n: number; cells: string[] };

function mapRows(table: Line[]): RawRow[] {
  const headerIdx = table.findIndex((r) => r.cells.slice(0, MAX_COLUMNS).some((c) => HEADER_MAP.has(norm(c))));
  if (headerIdx < 0) throw new ParseError('Не нашли строку заголовков. Скачайте шаблон и заполните его.');
  const header = table[headerIdx].cells.slice(0, MAX_COLUMNS).map((c) => HEADER_MAP.get(norm(c)) ?? null);
  const missing = COLUMNS.filter((c) => c.required && !header.includes(c.key)).map((c) => c.label);
  if (missing.length) throw new ParseError(`В файле нет обязательных колонок: ${missing.join(', ')}`);
  const rows: RawRow[] = [];
  for (const { n, cells } of table.slice(headerIdx + 1)) {
    if (cells.every((c) => !c?.trim())) continue;
    const row: RawRow = { __row: n };
    header.forEach((key, col) => {
      // Две колонки одного смысла («Артикул» и «Модель»): вторая не стирает первую
      if (key && !row[key]) row[key] = (cells[col] ?? '').trim();
    });
    rows.push(row);
  }
  return rows;
}

const tooManyRows = () => new ParseError(`В файле больше ${MAX_ROWS} строк. Разбейте на части и удалите пустые строки в конце.`);

/**
 * Помещается ли содержимое архива в max байт: распаковываем со счётчиком и останавливаемся на пределе. Размерам
 * в оглавлении не верим — их пишет тот, кто собрал файл. Библиотека та же, что внутри exceljs: список файлов совпадает.
 * null — это не архив.
 */
export async function fitsUnzipped(file: Buffer, max: number): Promise<boolean | null> {
  const zip = await JSZip.loadAsync(file).catch(() => null);
  if (!zip) return null;
  let left = max;
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    const fits = await new Promise<boolean>((resolve) => {
      const stream = entry.nodeStream() as Readable;
      stream.on('data', (chunk: Buffer) => {
        left -= chunk.length;
        if (left >= 0) return;
        stream.pause();
        resolve(false);
      });
      stream.on('end', () => resolve(true));
      // Повреждённый файл внутри архива: причину назовёт сам разбор
      stream.on('error', () => resolve(true));
    });
    if (!fits) return false;
  }
  return true;
}

/** «455.175» из формулы или фида — это 455 рублей с копейками. В тексте прайса так пишут тысячи: отличаем лишним нулём */
const decimal = (s: string) => (/^\d{1,3}\.\d{3}$/.test(s) ? `${s}0` : s);

const cellText = (v: ExcelJS.CellValue): string => {
  if (v == null) return '';
  if (typeof v === 'number') return decimal(String(v));
  if (typeof v === 'object') {
    if ('text' in v && typeof v.text === 'string') return v.text;
    if ('result' in v) return typeof v.result === 'number' ? decimal(String(v.result)) : String(v.result ?? '');
    if ('richText' in v) return v.richText.map((t) => t.text).join('');
    if (v instanceof Date) return v.toISOString().slice(0, 10);
  }
  return String(v);
};

export async function parseXlsx(buffer: Buffer): Promise<RawRow[]> {
  const fits = await fitsUnzipped(buffer, MAX_UNZIPPED);
  if (fits === false) throw new ParseError('Файл слишком большой после распаковки. Удалите лишние листы, картинки и пустые оформленные строки.');
  const wb = new ExcelJS.Workbook();
  try {
    if (fits === null) throw new Error('не архив');
    // Выпадающий список на всю колонку exceljs разворачивает в миллион объектов, а импорту он не нужен. Объединения
    // ячеек нужны: строки под ними берут значение первой
    await wb.xlsx.load(buffer as unknown as ArrayBuffer, { ignoreNodes: ['dataValidations', 'conditionalFormatting'] });
  } catch {
    throw new ParseError('Не удалось прочитать XLSX. Сохраните файл в Excel как «Книга Excel (.xlsx)».');
  }
  const ws = wb.worksheets.find((w) => w.name === 'Товары') ?? wb.worksheets[0];
  if (!ws) throw new ParseError('В файле нет листов');
  const table: Line[] = [];
  // columnCount каждый раз обходит весь лист — считаем один раз. Пустые оформленные строки (их бывает миллион) пропускаем
  const columns = Math.min(ws.columnCount, MAX_COLUMNS);
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    if (table.length > MAX_ROWS + SPARE_ROWS) return;
    const cells: string[] = [];
    for (let c = 1; c <= columns; c++) cells.push(cellText(row.getCell(c).value));
    table.push({ n, cells });
  });
  if (table.length > MAX_ROWS + SPARE_ROWS) throw tooManyRows();
  return mapRows(table);
}

/**
 * Текст файла в любой из ходовых кодировок. Русский Excel и 1С пишут CSV и фиды в windows-1251, новые программы —
 * в UTF-8, «Текст Юникод» из Excel — в UTF-16. Подписи внутри XML не верим, пока байты сами читаются как UTF-8:
 * сайты часто отдают UTF-8 с пометкой windows-1251.
 */
export function decodeText(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    // Один битый символ в большом файле UTF-8 — ещё не другая кодировка
    const text = new TextDecoder('utf-8').decode(data);
    const broken = text.match(/\ufffd/g)?.length ?? 0;
    const russian = text.match(/[а-яё]/gi)?.length ?? 0;
    if (russian > broken * 20) return text;
  }
  const declared = /^\s*<\?xml[^>]*encoding=["']([\w-]+)["']/i.exec(data.subarray(0, 200).toString('latin1'))?.[1].toLowerCase();
  const known = declared && declared !== 'utf-8' && /^(windows-125\d|cp125\d|koi8-[ru]|ibm866|cp866|iso-8859-\d+)$/.test(declared) ? declared : 'windows-1251';
  return new TextDecoder(known).decode(data);
}

/** Разделитель — тот, с которым в первых строках находится больше всего знакомых заголовков */
function delimiterOf(text: string) {
  const head = text.split(/\r?\n/, 30).join('\n');
  const known = (d: string) => Math.max(0, ...head.split('\n').map((l) => l.split(d).filter((c) => HEADER_MAP.has(norm(c))).length));
  return [';', '\t', ','].reduce((best, d) => (known(d) > known(best) ? d : best));
}

export function parseCsv(buffer: Buffer): RawRow[] {
  const text = decodeText(buffer);
  const delimiter = delimiterOf(text);
  try {
    const table = parseCsvSync(text, { delimiter, relax_column_count: true, relax_quotes: true, skip_empty_lines: false, to: MAX_ROWS + SPARE_ROWS + 1 }) as string[][];
    if (table.length > MAX_ROWS + SPARE_ROWS) throw tooManyRows();
    return mapRows(table.map((cells, i) => ({ n: i + 1, cells })));
  } catch (e) {
    if (e instanceof ParseError) throw e;
    throw new ParseError('Не удалось прочитать CSV: сохраните файл в Excel как «CSV (разделители — запятые)» или пришлите XLSX');
  }
}

/** Дата фида: «2026-12-30 14:05» без пояса — по Москве. Непонятная или из будущего — не верим */
export function feedDate(raw: string, now = new Date()): Date | undefined {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(raw.trim());
  if (!m) return undefined;
  const zone = !m[4] ? '+03:00' : m[4] === 'Z' ? 'Z' : `${m[4].slice(0, 3)}:${m[4].slice(-2)}`;
  const d = new Date(`${m[1]}T${m[2]}${m[3] ?? ':00'}${zone}`);
  return Number.isNaN(d.getTime()) || d > now ? undefined : d;
}

/** Названия параметров: у каждой программы свои. «Рост модели» и «Размер на фото» — не про вещь, их здесь нет */
const PARAMS: Partial<Record<ColumnKey, string[]>> = {
  size: ['Размер', 'Размер одежды', 'Российский размер', 'Размер RU', 'Размер RUS', 'Размер обуви', 'Размер головного убора', 'Размер производителя', 'Size'],
  height_range: ['Рост', 'Ростовка', 'Рост, см', 'Рост (см)', 'Height'],
  color: ['Цвет', 'Цвет товара', 'Основной цвет', 'Расцветка', 'Цвет производителя', 'Color'],
  gender: ['Пол', 'Для кого', 'Целевая аудитория', 'Gender'],
  fabric: ['Состав', 'Состав ткани', 'Материал', 'Ткань'],
  treatment: ['Обработка', 'Пропитка', 'Покрытие'],
  washing: ['Стирка', 'Уход', 'Уход за вещами'],
  specialties: ['Специальность', 'Специальности'],
  stock: ['Остаток', 'Количество', 'Остаток на складе'],
};

const ENTITIES: Record<string, string> = { nbsp: ' ', quot: '"', apos: "'", laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…', deg: '°', times: '×', lt: '<', gt: '>', amp: '&' };
/** Описание из HTML магазина: без тегов, а «&amp;laquo;», оставшееся после разбора XML, — обычным знаком */
const plainText = (html: string) =>
  html
    .replace(/<[^<>]+>/g, ' ')
    .replace(/&(?:#(\d{2,5})|([a-z]{2,6}));/g, (m, code, name) => (code ? (Number(code) < 32 ? ' ' : String.fromCodePoint(Number(code))) : (ENTITIES[name] ?? m)))
    .replace(/\s+/g, ' ')
    .trim();

/** Яндекс YML: offer → вариант, group_id (или vendorCode) → модель (ТЗ §10). */
export function parseYml(xml: string): Parsed {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', textNodeName: '#text', parseTagValue: false, isArray: (name) => ['offer', 'category', 'param', 'picture', 'outlet'].includes(name) });
  let doc: any;
  try {
    doc = parser.parse(xml);
  } catch {
    throw new ParseError('Фид не является корректным XML');
  }
  const shop = doc?.yml_catalog?.shop;
  if (!shop) throw new ParseError('Это не YML-фид: нет yml_catalog/shop');
  // Файл в этот момент перезаписывался или программа упала на полпути. Вещи из потерянного хвоста снялись бы с продажи
  if (!/<\/yml_catalog\s*>/i.test(xml.slice(-20_000))) throw new ParseError('Фид оборван: в конце файла нет </yml_catalog>. Товары не изменились — проверьте выгрузку');
  const text = (v: unknown) => (v == null ? '' : typeof v === 'object' ? String((v as any)['#text'] ?? '') : String(v)).trim();
  const cats = new Map<string, { name: string; parent: string }>();
  for (const c of shop.categories?.category ?? []) cats.set(String(c['@_id']), { name: text(c), parent: String(c['@_parentId'] ?? '') });
  // «Одежда > Халаты > Женские»: последнее слово часто ничего не говорит без родителя
  const path = (id: string) => {
    const out: string[] = [];
    for (let c = cats.get(id), n = 0; c && n < 8; c = cats.get(c.parent), n++) if (c.name) out.unshift(c.name);
    return out.join(PATH);
  };

  const offers: any[] = shop.offers?.offer ?? [];
  if (offers.length > MAX_ROWS) throw new ParseError(`В фиде больше ${MAX_ROWS} предложений`);
  const rows = offers.map((o: any, i: number): RawRow => {
    const params = new Map<string, string>();
    for (const p of o.param ?? []) {
      const key = norm(String(p['@_name'] ?? ''));
      // Два значения одного параметра: «Пол» Женский и Мужской — это унисекс
      params.set(key, params.has(key) ? `${params.get(key)}, ${text(p)}` : text(p));
    }
    const param = (key: ColumnKey) => (PARAMS[key] ?? []).map((n) => params.get(norm(n))).find(Boolean) ?? '';
    const dims = text(o.dimensions).split('/').map((n) => Math.round(Number(n.replace(',', '.')) * 10));
    const boxed = dims.length === 3 && dims.every((d) => d > 0);
    const weightKg = Number(text(o.weight).replace(',', '.'));
    const off = String(o['@_available'] ?? 'true') === 'false' || String(o['@_disabled'] ?? o.disabled ?? '') === 'true';
    // Остаток по складам: <outlets><outlet id="1" instock="5"/></outlets>
    const outlets = (o.outlets?.outlet ?? []).map((x: any) => Number(x['@_instock'] ?? NaN)).filter((n: number) => Number.isFinite(n));
    const count = text(o.count) || text(o.quantity) || text(o.stock) || text(o.stock_quantity) || (outlets.length ? String(outlets.reduce((a: number, b: number) => a + b, 0)) : '') || param('stock');
    return {
      __row: i + 1,
      external_id: text(o['@_group_id']) || text(o.vendorCode) || text(o['@_id']),
      title: text(o.name) || [text(o.typePrefix), text(o.model)].filter(Boolean).join(' '),
      brand: text(o.vendor),
      category: path(text(o.categoryId)),
      gender: param('gender'),
      fabric: param('fabric'),
      treatment: param('treatment'),
      washing: param('washing'),
      description: cut(plainText(text(o.description)), MAX_DESCRIPTION),
      specialties: param('specialties'),
      sku: text(o['@_id']),
      size: param('size'),
      height_range: param('height_range'),
      color: param('color'),
      price: decimal(text(o.price)),
      old_price: decimal(text(o.oldprice) || text(o.old_price)),
      stock: off ? '0' : count || 'есть',
      weight_g: Number.isFinite(weightKg) && weightKg > 0 ? String(Math.round(weightKg * 1000)) : '',
      length_mm: boxed ? String(dims[0]) : '',
      width_mm: boxed ? String(dims[1]) : '',
      height_mm: boxed ? String(dims[2]) : '',
      photos: (o.picture ?? []).map(text).filter(Boolean).join('|'),
    };
  });
  return { rows, dataAt: feedDate(String(doc.yml_catalog['@_date'] ?? '')) };
}

export type FileKind = 'xlsx' | 'csv' | 'yml';

/** Вызывается в отдельном потоке — parse-worker.ts */
export async function parseFile(kind: FileKind, data: Buffer): Promise<Parsed> {
  if (kind === 'yml') return parseYml(decodeText(data));
  return { rows: kind === 'csv' ? parseCsv(data) : await parseXlsx(data) };
}

/** Шаблон XLSX: лист «Товары» с примером и лист «Инструкция». */
export async function buildTemplate(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Товары');
  ws.columns = COLUMNS.map((c) => ({ header: c.label, key: c.key, width: Math.max(14, c.label.length + 4) }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE3ECE7' } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  const example = {
    external_id: 'MT-1101', title: 'Костюм «Хирург»', brand: 'МедТекс', category: 'Костюмы', gender: 'Унисекс',
    fabric: '65% ПЭ · 35% хлопок', treatment: 'Антибактериальная', washing: 'до 60° · 600+ циклов',
    description: 'Классический скраб-костюм для операционной и приёма.', specialties: 'Хирург, Стоматолог-хирург',
    price: 4590, old_price: 5290, stock: 12, weight_g: 600, length_mm: 300, width_mm: 250, height_mm: 50,
    photos: 'https://example.ru/1.jpg|https://example.ru/2.jpg|https://example.ru/3.jpg',
  };
  ws.addRow({ ...example, sku: 'MT-1101-TL-M', size: 'M', height_range: '170–176', color: 'Бирюзовый' });
  ws.addRow({ ...example, sku: 'MT-1101-TL-L', size: 'L', height_range: '170–176', color: 'Бирюзовый', stock: 7 });

  const help = wb.addWorksheet('Инструкция');
  help.columns = [{ header: 'Колонка', width: 26 }, { header: 'Обязательна', width: 14 }, { header: 'Как заполнять', width: 70 }];
  help.getRow(1).font = { bold: true };
  for (const c of COLUMNS) help.addRow([c.label, c.required ? 'да' : '', c.hint]);
  help.addRow([]);
  help.addRow(['Одна строка — один вариант (размер × цвет). Строки одной модели объединяются по «Артикул модели».']);
  help.addRow(['Новые товары уходят на модерацию; у существующих цены и остатки обновляются сразу.']);
  help.addRow(['Остаток — сколько вещей у вас на складе вместе с уже проданными, но не отгруженными: заказы сайта мы вычтем сами.']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
