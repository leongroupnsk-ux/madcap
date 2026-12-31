import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { COLUMNS, MAX_ROWS, ParseError, buildTemplate, parseCsv, parseXlsx, parseYml, fitsUnzipped } from '../src/import/parse';
import { parseInWorker } from '../src/import/parse-worker';
import { scrub } from '../src/monitoring/error-alerts.service';
import { corrections, editDistance } from '../src/storefront/search-text';

const HEAD = COLUMNS.map((c) => c.label);
const row = (i: number) => COLUMNS.map((c) => (c.key === 'sku' ? `S-${i}` : 'x'));
const took = async (work: () => unknown) => {
  const t = performance.now();
  await work();
  return performance.now() - t;
};

/** Файл поставщика: время и память не должны зависеть от его странностей, а сайт не должен останавливаться из-за разбора */
describe('разбор файлов поставщика', () => {
  it('YML: описание из HTML магазина — без тегов, знаки обычные, 10 000 вещей разбираются быстро', async () => {
    const d = '&lt;p&gt;Ткань &amp;laquo;Стрейч&amp;raquo;&amp;nbsp;&amp;mdash; &lt;b&gt;72%&lt;/b&gt;&amp;#00;&amp;#8381;&lt;/p&gt;';
    const feed = (n: number, text: string) =>
      `<yml_catalog><shop><offers>${Array.from({ length: n }, (_, i) => `<offer id="${i}"><name>Халат &quot;Доктор&quot;</name><price>3000</price><description>${text}</description></offer>`).join('')}</offers></shop></yml_catalog>`;
    expect(parseYml(feed(1, d)).rows[0]).toMatchObject({ title: 'Халат "Доктор"', description: 'Ткань «Стрейч» — 72% ₽' });
    let rows: unknown[] = [];
    expect(await took(() => (rows = parseYml(feed(10_000, d.repeat(8))).rows))).toBeLessThan(5000);
    expect(rows).toHaveLength(10_000);
  });

  it('XLSX: 3000 строк — быстро, номера строк как в Excel', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Товары');
    ws.addRow(HEAD);
    for (let i = 0; i < 3000; i++) ws.addRow(row(i));
    ws.spliceRows(3, 0, [], []);
    const file = Buffer.from(await wb.xlsx.writeBuffer());
    let rows: Awaited<ReturnType<typeof parseXlsx>> = [];
    expect(await took(async () => (rows = await parseXlsx(file)))).toBeLessThan(3000);
    expect(rows).toHaveLength(3000);
    expect([rows[0].__row, rows[1].__row]).toEqual([2, 5]);
  });

  it('XLSX: оформление до последней строки и случайная ячейка далеко справа не мешают', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Товары');
    ws.addRow(HEAD);
    ws.addRow(row(1));
    ws.getCell('XFD2').value = 'случайно';
    ws.getCell('A1048576').font = { bold: true };
    const file = Buffer.from(await wb.xlsx.writeBuffer());
    let n = 0;
    expect(await took(async () => (n = (await parseXlsx(file)).length))).toBeLessThan(2000);
    expect(n).toBe(1);
  });

  it('XLSX: архив, который разворачивается в сотни мегабайт, отклоняется до распаковки', async () => {
    const template = await buildTemplate();
    expect(await fitsUnzipped(template, 1048576)).toBe(true);
    expect(await fitsUnzipped(template, template.length)).toBe(false);
    const data = Buffer.alloc(150 * 1048576);
    for (const declared of [data.length, 100]) {
      // Второй файл заявляет в оглавлении 100 байт, а разворачивается в 150 МБ
      const bomb = zip('xl/media/a.bin', data, declared);
      expect(bomb.length).toBeLessThan(1048576);
      await expect(parseXlsx(bomb), String(declared)).rejects.toThrow(/после распаковки/);
    }
    // Оглавление, которое называет не все свои файлы: библиотека разбора такие файлы всё равно видит
    const hidden = await JSZip.loadAsync(template);
    hidden.file('xl/media/a.bin', data);
    const tricky = await hidden.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const end = tricky.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    tricky.writeUInt16LE(1, end + 8);
    tricky.writeUInt16LE(1, end + 10);
    await expect(parseXlsx(tricky)).rejects.toThrow(/после распаковки/);
    await expect(parseXlsx(Buffer.from('не архив'))).rejects.toThrow(/Не удалось прочитать XLSX/);
    await expect(parseXlsx(template)).resolves.toHaveLength(2);
  });

  it('CSV: миллион пустых строк и миллион колонок', async () => {
    const blank = Buffer.from(`${HEAD.join(';')}\n${row(1).join(';')}\n${'\n'.repeat(1_000_000)}`);
    expect(await took(() => expect(() => parseCsv(blank)).toThrow(/больше 10000 строк/))).toBeLessThan(1500);
    const wide = Buffer.from(`${HEAD.join(';')}${';'.repeat(1_000_000)}\n${row(1).join(';')}\n${'x\n'.repeat(5000)}`);
    expect(await took(() => expect(parseCsv(wide)).toHaveLength(5001))).toBeLessThan(2000);
    expect(parseCsv(Buffer.from(`${HEAD.join(';')}\n\n\n${row(1).join(';')}`))[0].__row).toBe(4);
  });

  it('YML: описание из одних «<» и слишком длинный фид', async () => {
    const yml = (offers: string) => `<yml_catalog><shop><categories><category id="1">Халаты</category></categories><offers>${offers}</offers></shop></yml_catalog>`;
    const evil = yml(`<offer id="1"><name>Халат</name><description><![CDATA[${'<'.repeat(1_000_000)}]]></description></offer>`);
    expect(await took(() => expect(parseYml(evil).rows).toHaveLength(1))).toBeLessThan(1500);
    expect(parseYml(yml('<offer id="1"><description><![CDATA[<p>Тёплый <b>халат</b></p>]]></description></offer>')).rows[0].description).toBe('Тёплый халат');
    expect(() => parseYml(yml('<offer id="1"/>'.repeat(MAX_ROWS + 1)))).toThrow(ParseError);
    expect(() => parseYml(yml('<offer/>'.repeat(MAX_ROWS + 1)))).toThrow(ParseError);
    expect(parseYml(yml('<offer id="1"/>'.repeat(MAX_ROWS))).rows).toHaveLength(MAX_ROWS);
    // Оформление длиннее предела описания: текст сохраняется целиком, обрывков разметки нет
    const styled = `<p style="${'margin: 0; '.repeat(30)}">Плотная ткань.</p>`.repeat(80);
    const text = parseYml(yml(`<offer id="1"><description><![CDATA[${styled}<p>Стирать при 60°</p>]]></description></offer>`)).rows[0].description!;
    expect(styled.length).toBeGreaterThan(20_000);
    expect(text).toMatch(/^Плотная ткань\. .*Стирать при 60°$/);
    expect(text).not.toContain('margin');
  });

  it('объединённые ячейки читаются, выпадающий список на всю колонку не замедляет', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Товары');
    ws.addRow(HEAD);
    ws.addRow(row(1));
    ws.addRow(row(2));
    ws.getCell('B2').value = 'Халат';
    ws.mergeCells('B2:B3');
    const file = await edit(Buffer.from(await wb.xlsx.writeBuffer()), 'xl/worksheets/sheet1.xml', (xml) =>
      xml.replace('</mergeCells>', `</mergeCells><dataValidations count="1"><dataValidation type="list" sqref="D2:G1048576"><formula1>"Халаты,Костюмы"</formula1></dataValidation></dataValidations>`),
    );
    let rows: Awaited<ReturnType<typeof parseXlsx>> = [];
    expect(await took(async () => (rows = await parseXlsx(file)))).toBeLessThan(1000);
    expect(rows.map((r) => r.title)).toEqual(['Халат', 'Халат']);
  });

  it('поток разбора: результат и отказ — как обычно, файл не по силам — отказ с причиной, а сайт продолжает отвечать', async () => {
    expect((await parseInWorker('xlsx', await buildTemplate())).rows).toHaveLength(2);
    expect((await parseInWorker('csv', Buffer.from(`${HEAD.join(';')}\n${row(1).join(';')}`))).rows).toHaveLength(1);
    await expect(parseInWorker('yml', Buffer.from('<html></html>'))).rejects.toThrow(/Это не YML-фид/);
    await expect(parseInWorker('yml', Buffer.from('<html></html>'))).rejects.toBeInstanceOf(ParseError);
    // Объединение на весь лист — 17 миллиардов ячеек: раньше процесс API завершался по нехватке памяти
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Товары');
    ws.addRow(HEAD);
    ws.mergeCells('A5:B6');
    const huge = await edit(Buffer.from(await wb.xlsx.writeBuffer()), 'xl/worksheets/sheet1.xml', (xml) => xml.replace('A5:B6', 'A5:XFD1048576'));
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    await expect(parseInWorker('xlsx', huge, { memoryMb: 128, timeoutMs: 30_000 })).rejects.toThrow(/слишком сложный/);
    await expect(parseInWorker('xlsx', huge, { memoryMb: 768, timeoutMs: 300 })).rejects.toThrow(/слишком сложный/);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(20);
    // После неудачи следующий файл разбирается
    expect((await parseInWorker('xlsx', await buildTemplate())).rows).toHaveLength(2);
  }, 60_000);
});

describe('расчёты на тексте посетителя', () => {
  it('очистка текста ошибки: длинный заголовок не занимает процесс, личные данные на краю обрезки не остаются', async () => {
    expect(await took(() => scrub(`unsupported charset "${'A'.repeat(200_000)}"`))).toBeLessThan(50);
    expect(scrub('A'.repeat(200_000))).toBe('<длинный текст>');
    const edge = scrub(`${'https://example.ru/x '.repeat(94)}ivan.petrov@example.ru ${'б'.repeat(3000)}`, 5000);
    expect(edge).not.toContain('ivan');
  });

  it('расстояние правок совпадает с определением, далёкие слова — max + 1', () => {
    const exact = (a: string, b: string) => {
      const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)));
      for (let i = 1; i <= a.length; i++)
        for (let j = 1; j <= b.length; j++) {
          d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
          if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
        }
      return d[a.length][b.length];
    };
    // Простой генератор с постоянным началом: прогон повторяется один в один
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    const word = () => Array.from({ length: rnd(9) }, () => 'абвг'[rnd(4)]).join('');
    for (let i = 0; i < 30_000; i++) {
      const [a, b, max] = [word(), word(), rnd(4)];
      expect(editDistance(a, b, max), `${a}|${b}|${max}`).toBe(Math.min(exact(a, b), max + 1));
    }
    expect(editDistance('а'.repeat(300), 'а'.repeat(301))).toBe(1);
  });

  it('исправление слова по словарю из 10 000 слов — миллисекунды', async () => {
    const vocab = Array.from({ length: 10_000 }, (_, i) => `слово${i.toString(36)}`.padEnd(8 + (i % 6), 'абвгд'));
    corrections('разогрев', vocab);
    expect(await took(() => corrections('бессмыслица', vocab))).toBeLessThan(60);
  });
});

/** Правка файла внутри XLSX */
async function edit(file: Buffer, name: string, change: (xml: string) => string): Promise<Buffer> {
  const z = await JSZip.loadAsync(file);
  const before = await z.file(name)!.async('string');
  const after = change(before);
  expect(after).not.toBe(before);
  z.file(name, after);
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** Архив из одного файла с любым заявленным размером: библиотека неверный размер не запишет */
function zip(name: string, data: Buffer, declared: number): Buffer {
  const packed = deflateRawSync(data);
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(declared, 22);
  local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(declared, 24);
  central.writeUInt16LE(n.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + n.length, 12);
  end.writeUInt32LE(local.length + n.length + packed.length, 16);
  return Buffer.concat([local, n, packed, central, n, end]);
}
