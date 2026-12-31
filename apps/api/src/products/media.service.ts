import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { MAX_PHOTO_MB, MAX_PHOTOS, MAX_VIDEO_MB, MAX_VIDEO_SECONDS, MAX_VIDEOS } from '@aesculap/shared';
import type { ProductMedia } from '@prisma/client';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { JobsService } from '../common/jobs.service';
import { retryDeadlock } from '../common/deadlock';
import { PrismaService } from '../common/prisma.service';
import { photoVariantKeys, thumbOf } from '../common/image-keys';
import { withImage } from '../common/images';
import { cleanUploads } from '../common/upload';
import { StorageService } from '../common/storage.service';
import { ThumbsService } from '../common/thumbs.service';
import { fetchRemote } from './remote-fetch';

const run = promisify(execFile);


const thumbKey = thumbOf;

@Injectable()
export class MediaService implements OnModuleInit {
  private readonly logger = new Logger('Media');

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly jobs: JobsService,
    private readonly thumbs: ThumbsService,
  ) {}

  async onModuleInit() {
    await cleanUploads().catch((e: Error) => this.logger.warn(`временные загрузки: ${e.message}`));
    this.jobs.register('media:poster', (d: { mediaId: string }) => this.makePoster(d.mediaId));
  }

  view(m: ProductMedia) {
    return {
      id: m.id,
      type: m.type,
      url: this.storage.publicUrl(m.storageKey),
      thumbUrl: m.type === 'photo' ? this.storage.publicUrl(thumbKey(m.storageKey)) : this.storage.publicUrl(m.posterKey),
      posterUrl: this.storage.publicUrl(m.posterKey),
      isMain: m.isMain,
      colorId: m.colorId,
      position: m.position,
      approved: m.approved,
      width: m.width,
      height: m.height,
      durationS: m.durationS,
    };
  }

  /** Фото → WebP до 2000 px + превью 600 px + копии 320/640/1200 для srcset; метаданные (EXIF, геометки) не переносятся. */
  private async storePhoto(productId: string, input: Buffer) {
    const { full, thumb } = await withImage(input, 'Файл не похож на изображение', async (img, meta) => {
      if (!meta.width || !meta.height || meta.width < 400 || meta.height < 400) {
        throw new BadRequestException({ message: 'Фото должно быть не меньше 400×400 px' });
      }
      return {
        full: await img.clone().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer({ resolveWithObject: true }),
        thumb: await img.clone().resize({ width: 600, height: 800, fit: 'cover' }).webp({ quality: 78 }).toBuffer(),
      };
    });
    const id = randomUUID();
    const key = `public/products/${productId}/${id}.webp`;
    await this.storage.put(key, full.data);
    await this.storage.put(thumbKey(key), thumb);
    await this.thumbs.ensurePhoto(key, full.data, thumb);
    return { id, key, width: full.info.width, height: full.info.height, size: full.data.length };
  }

  private async countMedia(productId: string) {
    const rows = await this.prisma.productMedia.groupBy({ by: ['type'], where: { productId }, _count: true });
    return { photo: rows.find((r) => r.type === 'photo')?._count ?? 0, video: rows.find((r) => r.type === 'video')?._count ?? 0 };
  }

  async addPhoto(productId: string, data: Buffer, from?: { url: string; index: number }): Promise<ProductMedia> {
    if (data.length > MAX_PHOTO_MB * 1048576) throw new BadRequestException({ message: `Фото больше ${MAX_PHOTO_MB} МБ` });
    const counts = await this.countMedia(productId);
    if (counts.photo >= MAX_PHOTOS) throw new BadRequestException({ message: `Не больше ${MAX_PHOTOS} фото` });
    const stored = await this.storePhoto(productId, data);
    const create = this.prisma.productMedia.create({
      data: {
        id: stored.id,
        productId,
        type: 'photo',
        storageKey: stored.key,
        // Место в списке поставщика, а не порядок скачивания: главное фото — первое по списку
        position: from ? from.index : 100 + counts.photo,
        isMain: counts.photo === 0,
        width: stored.width,
        height: stored.height,
        sizeBytes: stored.size,
        sourceUrl: from?.url,
      },
    });
    const media = await create.catch(async (e) => {
      // Файл уже лежит, а записи не будет: без неё его никто не найдёт и не удалит
      await this.deleteFiles({ type: 'photo', storageKey: stored.key, posterKey: null });
      // То же фото успел добавить соседний синк фида
      const twin = from && (e as { code?: string }).code === 'P2002' ? await this.prisma.productMedia.findFirst({ where: { productId, sourceUrl: from.url } }) : null;
      if (!twin) throw e;
      return twin;
    });
    if (from) await this.pickMain(productId);
    return media;
  }

  /** Фото качаются одновременно, и первым может прийти третье. Порядок, который поставщик задал сам, не трогаем */
  private async pickMain(productId: string) {
    await retryDeadlock(() => this.prisma.$transaction(async (tx) => {
      // Сначала товар, потом фото — как в карточке и модерации: иначе два синка ждали бы друг друга. Запрос после блокировки видит все фото
      const [p] = await tx.$queryRaw<{ manualOverride: boolean }[]>`SELECT "manualOverride" FROM products WHERE id = ${productId}::uuid FOR NO KEY UPDATE`;
      if (!p || p.manualOverride) return;
      await tx.$executeRaw`
        UPDATE product_media m SET "isMain" = NOT m."isMain"
        WHERE m."productId" = ${productId}::uuid AND m.type = 'photo'
          AND m."isMain" <> (m.id = (SELECT f.id FROM product_media f WHERE f."productId" = ${productId}::uuid AND f.type = 'photo' ORDER BY f.position, f."createdAt" LIMIT 1))`;
    }));
  }

  async addPhotoFromUrl(productId: string, url: string, index = 100): Promise<ProductMedia> {
    const existing = await this.prisma.productMedia.findFirst({ where: { productId, sourceUrl: url } });
    if (existing) {
      // Прошлая попытка записала фото и оборвалась: главное могло остаться прежним
      await this.pickMain(productId);
      return existing;
    }
    // Многие серверы не знают расширения .heic и отдают такие фото как двоичный файл или без типа; что внутри, решит storePhoto
    const { data } = await fetchRemote(url, MAX_PHOTO_MB * 1048576, /^(image\/.*|(application|binary)\/octet-stream|)$/);
    return this.addPhoto(productId, data, { url, index });
  }

  /** Видео mp4 ≤ 100 МБ и ≤ 60 с, без перекодирования; постер — фоновой задачей (ТЗ §7.3). */
  async addVideo(productId: string, file: string): Promise<ProductMedia> {
    const { size } = await stat(file);
    if (size > MAX_VIDEO_MB * 1048576) throw new BadRequestException({ message: `Видео больше ${MAX_VIDEO_MB} МБ` });
    const counts = await this.countMedia(productId);
    if (counts.video >= MAX_VIDEOS) throw new BadRequestException({ message: `Не больше ${MAX_VIDEOS} видео` });
    let probe: { format?: { duration?: string; format_name?: string }; streams?: { codec_type: string; width?: number; height?: number }[] };
    try {
      const { stdout } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 20_000 });
      probe = JSON.parse(stdout);
    } catch {
      throw new BadRequestException({ message: 'Не удалось прочитать видео. Нужен файл mp4.' });
    }
    const duration = Number(probe.format?.duration ?? 0);
    const video = probe.streams?.find((s) => s.codec_type === 'video');
    if (!probe.format?.format_name?.includes('mp4') || !video) throw new BadRequestException({ message: 'Нужен файл mp4 с видеодорожкой' });
    if (duration > MAX_VIDEO_SECONDS + 0.5) throw new BadRequestException({ message: `Видео длиннее ${MAX_VIDEO_SECONDS} секунд` });
    const id = randomUUID();
    const key = `public/products/${productId}/${id}.mp4`;
    await this.storage.putFile(key, file);
    const media = await this.prisma.productMedia.create({
      data: { id, productId, type: 'video', storageKey: key, position: 200 + counts.video, durationS: duration, width: video.width, height: video.height, sizeBytes: size },
    });
    // Видео уже сохранено: без постера оно работает, а ошибка здесь заставила бы загружать его второй раз
    await this.jobs.enqueue('media:poster', { mediaId: id }).catch((e: Error) => this.logger.error(`Постер для ${id}: ${e.message}`));
    return media;
  }

  private async makePoster(mediaId: string) {
    const media = await this.prisma.productMedia.findUnique({ where: { id: mediaId } });
    if (!media || media.type !== 'video' || media.posterKey) return;
    const dir = await mkdtemp(join(tmpdir(), 'aesc-'));
    try {
      const out = join(dir, 'poster.png');
      const at = Math.min(1, (media.durationS ?? 1) / 2).toFixed(2);
      await run('ffmpeg', ['-v', 'error', '-ss', at, '-i', this.storage.localPath(media.storageKey), '-frames:v', '1', '-y', out], { timeout: 30_000 });
      const poster = await sharp(await readFile(out)).resize({ width: 1200, height: 1200, fit: 'inside' }).webp({ quality: 80 }).toBuffer();
      const posterKey = media.storageKey.replace(/\.mp4$/, '_poster.webp');
      await this.storage.put(posterKey, poster);
      await this.prisma.productMedia.update({ where: { id: mediaId }, data: { posterKey } });
    } catch (e) {
      this.logger.error(`Постер для ${mediaId}: ${(e as Error).message}`);
      throw e;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async deleteFiles(m: Pick<ProductMedia, 'type' | 'storageKey' | 'posterKey'>) {
    await this.storage.remove(m.storageKey);
    if (m.type === 'photo') for (const k of [thumbKey(m.storageKey), ...photoVariantKeys(m.storageKey)]) await this.storage.remove(k);
    await this.storage.remove(m.posterKey);
  }

  async deleteMedia(ids: string[]) {
    if (!ids.length) return;
    const rows = await this.prisma.productMedia.findMany({ where: { id: { in: ids } } });
    await this.prisma.productMedia.deleteMany({ where: { id: { in: ids } } });
    await this.deleteFilesOf(rows);
  }

  /** Записи уже удалены вместе с товаром — остались файлы */
  async deleteFilesOf(rows: Pick<ProductMedia, 'type' | 'storageKey' | 'posterKey'>[]) {
    for (const m of rows) await this.deleteFiles(m);
  }
}
