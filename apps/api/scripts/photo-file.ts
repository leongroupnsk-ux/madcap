/**
 * Фото покупателя, который попросил свои файлы (на диске они зашифрованы). Этим же проверяют ключ после восстановления из копии.
 *   docker compose -f docker-compose.prod.yml --env-file .env.production exec -T api npx tsx scripts/photo-file.ts почта@покупателя                  список фото
 *   docker compose -f docker-compose.prod.yml --env-file .env.production exec -T api npx tsx scripts/photo-file.ts почта@покупателя 1 > foto-1.webp   само фото
 * В контейнере открытой копии не остаётся. Выдача записывается в журнал действий (user.photo.export).
 */
import { PrismaClient } from '@prisma/client';
import { StorageService } from '../src/common/storage.service';
import { buyerPhotos, photoFile } from '../src/me/photo-file';

const [email, no] = process.argv.slice(2);
if (!email?.includes('@') || (no && !/^[1-9]\d?$/.test(no))) {
  console.error('Укажите почту покупателя и номер фото: npx tsx scripts/photo-file.ts anna@example.ru 1 > foto-1.webp. Без номера — список фото');
  process.exit(1);
}

const prisma = new PrismaClient();
(async () => {
  if (no) return void process.stdout.write(await photoFile(prisma, new StorageService(), email, Number(no)));
  const photos = await buyerPhotos(prisma, email);
  console.log(photos.length ? photos.map((p, i) => `${i + 1}. загружено ${p.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`).join('\n') : 'Фото нет');
})()
  .catch((e: Error) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
