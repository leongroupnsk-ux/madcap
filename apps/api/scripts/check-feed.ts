/**
 * Проверка фида или прайса поставщика до подключения: сколько строк пройдёт и что останется сопоставить.
 * База не нужна: справочники — стартовые (prisma/dictionaries.ts). Ничего не записывает.
 *
 *   pnpm --filter @aesculap/api feed:check ~/Downloads/feed.xml
 */
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { CATEGORIES, COLORS, SPECIALTIES } from '../prisma/dictionaries';
import { slugify } from '../src/common/slug';
import { parseFile } from '../src/import/parse';
import { validateRows } from '../src/import/validate';

const none = { weightG: null, lengthMm: null, widthMm: null, heightMm: null };

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Укажите файл: .xml/.yml, .csv или .xlsx');
  const ext = extname(file).toLowerCase();
  const kind = ext === '.csv' ? 'csv' : ext === '.xlsx' ? 'xlsx' : 'yml';
  const { rows, dataAt } = await parseFile(kind, await readFile(file));
  const v = validateRows(rows, {
    categories: CATEGORIES.flatMap((c) => [
      { id: c.name, name: c.name, slug: slugify(c.name), parentId: null, slot: c.slot, ...none },
      ...(c.children ?? []).map((n) => ({ id: n.name, name: n.name, slug: slugify(n.name), parentId: c.name, slot: n.slot, ...none })),
    ]),
    colors: COLORS.map(([name]) => ({ id: name, name })),
    specialties: Object.values(SPECIALTIES).flat().map((name) => ({ id: name, name })),
    brands: [], mappings: [], supplierName: 'Поставщик',
  });
  const ok = rows.length - v.errorRows;
  console.log(`Строк: ${rows.length}, без ошибок: ${ok} (${rows.length ? Math.round((ok / rows.length) * 1000) / 10 : 0}%), с замечаниями: ${v.warningRows}${dataAt ? `, данные на ${dataAt.toISOString()}` : ''}`);
  for (const s of v.summary) console.log(`${s.level === 'error' ? 'ошибка   ' : 'замечание'} ${String(s.count).padStart(6)}  ${s.message}  (строки ${s.rows.join(', ')})`);
  if (v.unknown.length) console.log(`\nСопоставить в кабинете: ${v.unknown.map((u) => `${u.kind} «${u.label}» × ${u.count}`).join('; ')}`);
  const seen = new Set<string>();
  console.log('\nКак разобраны размеры и рост:');
  for (const g of v.payload.groups) for (const x of g.variants) {
    const line = `${x.supplierSize ?? x.size} → ${[x.size, x.heightRange].filter(Boolean).join(', ')}`;
    if (!seen.has(line) && seen.size < 60) { seen.add(line); console.log('  ' + line); }
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
