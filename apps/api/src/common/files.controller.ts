import { Controller, Get, HttpException, NotFoundException, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { StorageService } from './storage.service';
import { ThumbsService } from './thumbs.service';

const TYPES: Record<string, string> = { webp: 'image/webp', jpg: 'image/jpeg', png: 'image/png', mp4: 'video/mp4', mov: 'video/quicktime', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };

/** Ошибка пакета send: status — 404, 412, 416…, headers — что добавить в ответ (Content-Range при 416) */
type SendError = Error & { status?: number; code?: string; headers?: Record<string, string> };

/**
 * Отдача публичных файлов (медиа товаров, обложки). Ключи неизменяемые (uuid в имени, версия в имени копий — image-keys.ts),
 * поэтому кэш вечный: `public, max-age=31536000, immutable`. Копию по ширине, которой ещё нет, создаёт ThumbsService.
 */
@Controller('files')
export class FilesController {
  constructor(
    private readonly storage: StorageService,
    private readonly thumbs: ThumbsService,
  ) {}

  @Get('*path')
  async get(@Param('path') path: string | string[], @Res() res: Response) {
    const rel = Array.isArray(path) ? path.join('/') : path;
    const key = `public/${rel}`;
    let exists = false;
    try {
      exists = (await this.storage.exists(key)) || (await this.thumbs.ensureVariant(key));
    } catch {
      exists = false;
    }
    if (!exists) throw new NotFoundException();
    await this.send(res, key, TYPES[rel.split('.').pop() ?? ''] ?? 'application/octet-stream');
  }

  /**
   * Отдаёт файл средствами Express: они обрабатывают ошибку чтения, закрывают файл при обрыве соединения и понимают
   * запрос части файла (Range), без которого iPhone не проигрывает видео. Свой `createReadStream().pipe(res)` здесь
   * нельзя: необработанная ошибка потока завершает весь процесс API.
   */
  private send(res: Response, key: string, type: string): Promise<void> {
    const headers = { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' };
    return new Promise((resolve, reject) => {
      res.sendFile(key, { root: this.storage.root, cacheControl: false, headers }, (err?: SendError) => {
        if (!err) return resolve();
        // Ответ уже начат: статус не изменить, остаётся закрыть соединение (чаще всего его закрыл сам посетитель)
        if (res.headersSent || err.code === 'ECONNABORTED') {
          res.destroy();
          return resolve();
        }
        const status = err.status ?? 500;
        if (err.headers) res.set(err.headers);
        if (status === 404 || err.code === 'EISDIR') reject(new NotFoundException());
        else if (status < 500) reject(new HttpException({ message: 'Файл нельзя отдать по такому запросу' }, status));
        else reject(err);
      });
    });
  }
}
