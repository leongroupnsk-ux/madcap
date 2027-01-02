/**
 * Старые размеры и ростовки товаров — в написании справочника (docs/IMPORT.md). Один раз после обновления
 * с миграцией 20261230150000_stock_and_import; повторный запуск безопасен.
 *   pnpm --filter @aesculap/api sizes:backfill [--dry-run]
 *   docker compose -f docker-compose.prod.yml --env-file .env.production exec api npx tsx scripts/sizes-backfill.ts
 */
import { PrismaClient } from '@prisma/client';
import { backfillSizes } from '../src/products/sizes-backfill';

const dryRun = process.argv.includes('--dry-run');
const prisma = new PrismaClient();
backfillSizes(prisma, dryRun)
  .then((r) => {
    console.log(`Проверено вариантов: ${r.checked}, ${dryRun ? 'изменится' : 'изменено'}: ${r.changed}, непонятных: ${r.unknown.length}`);
    for (const u of r.unknown.slice(0, 200)) console.log(`  ${u.sku}  «${u.size}»${u.heightRange ? ` / «${u.heightRange}»` : ''}  ${u.product}`);
  })
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
