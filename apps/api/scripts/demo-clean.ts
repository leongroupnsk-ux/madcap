/**
 * Демо-данные на сайте: проверить и удалить. На сервере — через ops/demo-clean.sh, он сначала делает копию базы.
 *   npx tsx scripts/demo-clean.ts                              только проверка, ничего не меняет
 *   npx tsx scripts/demo-clean.ts --yes [--with-test-orders]   удалить и проверить, что ничего не осталось
 * Код выхода: 0 — демо-данных нет, 1 — есть (или удалить нельзя, причина напечатана), 2 — проверка не удалась.
 */
import { PrismaClient } from '@prisma/client';
import { DASHBOARD_CACHE_KEY } from '../src/admin/dashboard.service';
import type { PrismaService } from '../src/common/prisma.service';
import { RedisService } from '../src/common/redis.service';
import { StockService } from '../src/common/stock.service';
import { StorageService } from '../src/common/storage.service';
import { cleanDemo, demoBlockers, demoNotes, demoRows, filesLeft, finishFiles, scanDemo } from '../src/demo/demo-clean';
import { catalogChanged } from '../src/storefront/catalog-cache';

const args = process.argv.slice(2);
const unknown = args.filter((a) => !['--yes', '--with-test-orders'].includes(a));
if (unknown.length) {
  console.error(`Не знаю ключ ${unknown.join(', ')}. Есть --yes и --with-test-orders`);
  process.exit(2);
}
const opts = { withTestOrders: args.includes('--with-test-orders'), stand: process.env.ALLOW_TEST_PROVIDERS === '1' };
const prisma = new PrismaClient();
const storage = new StorageService();

const list = (title: string, lines: string[]) => lines.length && console.log(`\n${title}\n${lines.map((l) => `  • ${l}`).join('\n')}`);

async function main(): Promise<number> {
  const db = new URL(process.env.DATABASE_URL ?? 'postgresql://?');
  console.log(`База ${db.pathname.slice(1)} на ${db.hostname || 'локальном сокете'}`);
  const before = await scanDemo(prisma);
  const was = demoRows(before);
  const found = was.some(([, n]) => n);

  if (!args.includes('--yes')) {
    for (const [name, n] of was) console.log(`  ${name}: ${n}`);
    if (!found && (await filesLeft(prisma, storage))) {
      console.log('\nВ базе демо-данных нет, но прошлый запуск стёр не все файлы. Доделать: ops/demo-clean.sh --yes');
      return 1;
    }
    if (!found) {
      list('Проверьте сами:', await demoNotes(prisma));
      console.log('\nДемо-данных нет.');
      return 0;
    }
    list('Сначала решите:', await demoBlockers(prisma, before, opts));
    console.log('\nДемо-данные есть. Ничего не удалено. Удалить: ops/demo-clean.sh --yes (на своей машине — pnpm db:demo:clean --yes)');
    return 1;
  }

  let notes: string[] = [];
  if (found) {
    const r = await cleanDemo(prisma, new StockService(prisma as unknown as PrismaService), opts);
    if (r.blockers.length) {
      list('Удалять нельзя, ничего не изменено:', r.blockers);
      return 1;
    }
    notes = r.notes;
    const redis = new RedisService();
    await catalogChanged(redis);
    await redis.soft((c) => c.del(DASHBOARD_CACHE_KEY));
    redis.client.disconnect();
  }
  await finishFiles(prisma, storage);

  const left = demoRows(await scanDemo(prisma));
  for (const [i, [name, n]] of left.entries()) console.log(`  ${name}: было ${was[i]![1]}, осталось ${n}`);
  if (left.some(([, n]) => n)) {
    console.error('\nДемо-данные остались — запустите ещё раз');
    return 1;
  }
  list('Проверьте сами:', [...notes, ...(await demoNotes(prisma))]);
  console.log('\nДемо-данных не осталось, файлы удалены. Главная и журнал обновятся в течение 5 минут, карта сайта — в течение часа.');
  console.log('Если в .env.production есть DEMO_PASSWORD, удалите эту строку.');
  return 0;
}

main()
  .catch((e: Error) => {
    console.error(`Не получилось: ${e.message}`);
    return 2;
  })
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  });
