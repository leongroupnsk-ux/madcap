import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Injectable, PayloadTooLargeException, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { finalize, type Observable } from 'rxjs';

/**
 * Пределы формы с файлом — одни для всех загрузок. Без них число и размер текстовых полей не ограничены, и они копятся
 * в памяти, а имена вида a[1000000000] разворачиваются в массивы и занимают процесс. В наших формах — файл и до пяти
 * коротких полей с простыми именами.
 */
export const uploadLimits = (maxFileBytes: number): MulterOptions => ({
  limits: { fileSize: maxFileBytes, files: 1, fields: 5, parts: 6, fieldNameSize: 100, fieldSize: 1024, fieldNestingDepth: 0 } as MulterOptions['limits'],
  fileFilter: (req: Sized, file, accept) => {
    const photo = /^image\//.test(file.mimetype) || /\.hei[cf]$/i.test(file.originalname);
    req.tooBig = `${photo ? 'Фото' : 'Файл'} больше ${Math.floor(maxFileBytes / 1048576)} МБ.${photo ? ' Сделайте снимок в обычном режиме или отправьте скриншот.' : ''}`;
    accept(null, true);
  },
});

type Sized = { tooBig?: string };

/** multer отказывает по размеру сам, по-английски и без предела — человеку отвечаем текстом, который запомнил uploadLimits */
export function explainTooBig(e: unknown, req: object | null): unknown {
  const message = (req as Sized | null)?.tooBig;
  return e instanceof PayloadTooLargeException && message ? new PayloadTooLargeException({ message }) : e;
}

/** Сюда падают большие загрузки: видео в сто мегабайт в памяти процесса держать нельзя, их бывает несколько сразу */
export const uploadDir = join(tmpdir(), 'aesculap-uploads');

/** То же, но файл пишется на диск. Только вместе с DropUpload: он удаляет файл после ответа. */
export const diskUpload = (maxFileBytes: number): MulterOptions => ({ ...uploadLimits(maxFileBytes), dest: uploadDir });

/** Удаляет загруженный файл, чем бы запрос ни закончился. Ставится перед FileInterceptor: тогда видит и ошибки проверки параметров. */
@Injectable()
export class DropUpload implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      finalize(() => {
        const file = ctx.switchToHttp().getRequest<{ file?: { path?: string } }>().file;
        if (file?.path) void rm(file.path, { force: true }).catch(() => undefined);
      }),
    );
  }
}

/**
 * Загрузки, прерванные перезапуском, никто не удалит — убираем всё старше часа: при запуске и дальше каждые десять минут
 * (MediaService.sweepVideos). Сразу после перезапуска обрывки ещё свежие, и от идущей загрузки их не отличить.
 */
export async function cleanUploads(now = Date.now()): Promise<void> {
  await mkdir(uploadDir, { recursive: true });
  for (const name of await readdir(uploadDir)) {
    const file = join(uploadDir, name);
    const s = await stat(file).catch(() => null);
    if (s && now - s.mtimeMs > 3_600_000) await rm(file, { force: true });
  }
}
