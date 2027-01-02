import type { PrismaClient } from '@prisma/client';
import { readdir, rm, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BUYER_PHOTOS, type StorageService } from './storage.service';

/** lost — сколько из зашифрованных без записи в базе. failed — что не вышло и осталось как было; называем фото, а не покупателя */
export type PhotosEncrypted = { encrypted: number; lost: number; failed: { photo: string; reason: string }[] };

const USER = /^[0-9a-f-]{36}$/;
const PHOTO = /^([0-9a-f-]{36})\.webp$/;
const UNFINISHED = /^[0-9a-f-]{36}\.webp\.[0-9a-f-]{36}\.tmp$/;
const HOUR = 3_600_000;
const isGone = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
/** У ошибок диска в тексте путь, а в нём — чей это файл: оставляем только код */
const why = (e: NodeJS.ErrnoException) => (e.syscall && e.code) || e.message;

/** Запись прервали на полпути: само фото либо не сохранилось, либо осталось на месте. Свежий файл ещё может дописываться */
async function dropStale(file: string): Promise<void> {
  if (Date.now() - (await stat(file)).mtimeMs > HOUR) await rm(file);
}

/**
 * Фото покупателей, которые лежат открытыми (загружены до появления шифрования, вернулись из старой копии) или закрыты
 * прежним ключом, закрывает текущим. Готовые пропускает, поэтому запускать можно сколько угодно и с любого места.
 * Идёт по папке, а не по базе: файл, о котором база уже не знает, попал бы в копии открытым.
 */
export async function encryptPhotos(prisma: PrismaClient, storage: StorageService, lostWaitMs = 10_000): Promise<PhotosEncrypted> {
  const res: PhotosEncrypted = { encrypted: 0, lost: 0, failed: [] };
  const list = (key: string) => readdir(storage.localPath(key)).catch((e) => (isGone(e) ? [] : Promise.reject(e)));
  const attempt = async (key: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (e) {
      // Файла нет — удалили, пока шла работа
      if (!isGone(e)) res.failed.push({ photo: basename(key), reason: why(e as Error) });
    }
  };
  const lost: string[] = [];
  let sample: string | undefined;
  for (const user of (await list(BUYER_PHOTOS)).filter((name) => USER.test(name))) {
    for (const name of await list(`${BUYER_PHOTOS}/${user}`)) {
      const key = `${BUYER_PHOTOS}/${user}/${name}`;
      if (UNFINISHED.test(name)) await attempt(key, () => dropStale(storage.localPath(key)));
      const id = PHOTO.exec(name)?.[1];
      if (!id) continue;
      sample ??= key;
      await attempt(key, () =>
        storage.reencrypt(key, (replace) =>
          // Фото удаляют сначала из базы, потом с диска. Пока строка за нами, удаление ждёт и уберёт уже новый файл; нет строки — фото удаляют прямо сейчас
          prisma.$transaction(async (tx) => {
            const row = await tx.$queryRaw<unknown[]>`SELECT 1 FROM profile_photos WHERE id = ${id}::uuid FOR UPDATE`;
            if (!row.length) return void lost.push(key);
            await replace();
            res.encrypted++;
          }),
        ),
      );
    }
  }
  // Кто удалял, за это время закончил. Что осталось, уже никто не удалит
  if (lost.length) await sleep(lostWaitMs);
  for (const key of lost) {
    await attempt(key, () =>
      storage.reencrypt(key, async (replace) => {
        await replace();
        res.encrypted++;
        res.lost++;
      }),
    );
  }
  // Под прежним именем мог оказаться другой ключ. Пробуем открыть одно фото, чтобы сказать об этом сразу (readOr404), а не когда новые загрузки закроются не тем ключом
  if (sample) await storage.readOr404(sample).catch(() => undefined);
  return res;
}
