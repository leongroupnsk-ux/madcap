import { BadRequestException, ConflictException, Injectable, Logger, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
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
import { RedisService } from '../common/redis.service';
import { cleanUploads, uploadDir } from '../common/upload';
import { StorageService } from '../common/storage.service';
import { ThumbsService } from '../common/thumbs.service';
import { NotificationsService } from '../notifications/notifications.service';
import { fetchRemote } from './remote-fetch';
import type { RevisionData } from './products.service';
import { UnplayableVideo, convertVideo, planOf, readVideo, tooLarge } from './video';

const run = promisify(execFile);
const VIDEO_JOB = 'media:video';
const VIDEO_SWEEP = 'media:video-sweep';
/**
 * Сервер не справился с роликом. Задача пробует трижды за четверть часа, следующий раз — через сутки: сервер мог быть занят надолго.
 * После трёх таких дней дело уже не в случайном сбое, и без конца занимать процессор одним роликом нельзя.
 */
const TRIES_PAUSE_MS = 24 * 3_600_000;
const MAX_TRIES = 9;
const TRIES_TTL_S = 365 * 86_400;
const triesKey = (mediaId: string) => `video:tries:${mediaId}`;
/** Сколько раз брались за ролик и когда в последний раз */
type Tries = { count: number; at: number };
type VideoFile = Pick<ProductMedia, 'id' | 'productId' | 'storageKey' | 'videoState'>;

const thumbKey = thumbOf;

@Injectable()
export class MediaService implements OnModuleInit {
  private readonly logger = new Logger('Media');

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly jobs: JobsService,
    private readonly thumbs: ThumbsService,
    private readonly redis: RedisService,
    private readonly notifications: NotificationsService,
  ) {}

  async onModuleInit() {
    await this.cleanUploads();
    this.jobs.register(VIDEO_JOB, (d: { mediaId: string }) => this.prepareVideo(d.mediaId), { lane: 'video' });
    // Тоже в очереди видео: её знает только эта версия, и после отката расписание никого не тревожит задачей без обработчика
    this.jobs.register(VIDEO_SWEEP, () => this.sweepVideos(), { lane: 'video' });
    await this.jobs.repeat(VIDEO_SWEEP, 10 * 60_000);
  }

  private cleanUploads() {
    return cleanUploads().catch((e: Error) => this.logger.warn(`временные загрузки: ${e.message}`));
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
      videoState: m.videoState,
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

  /** id — номер, который придумала форма; from — откуда фото в фиде */
  async addPhoto(productId: string, data: Buffer, { id, from }: { id?: string; from?: { url: string; index: number } } = {}): Promise<ProductMedia> {
    if (data.length > MAX_PHOTO_MB * 1048576) throw new BadRequestException({ message: `Фото больше ${MAX_PHOTO_MB} МБ` });
    const counts = await this.countMedia(productId);
    if (counts.photo >= MAX_PHOTOS) throw new BadRequestException({ message: `Не больше ${MAX_PHOTOS} фото` });
    const stored = await this.storePhoto(productId, data);
    const create = this.prisma.productMedia.create({
      data: {
        id: id ?? stored.id,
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
      // То же фото успел добавить соседний синк фида или прошлый запрос формы, на который не пришёл ответ
      return this.twin(e, { productId, ...(from ? { sourceUrl: from.url } : { id }) });
    });
    if (from) await this.pickMain(productId);
    return media;
  }

  private async twin(e: unknown, where: { productId: string; id?: string; sourceUrl?: string }): Promise<ProductMedia> {
    if ((e as { code?: string }).code !== 'P2002') throw e;
    const found = await this.prisma.productMedia.findFirst({ where });
    if (!found) throw new ConflictException({ message: 'Файл с таким номером уже есть в другой карточке — обновите страницу' });
    return found;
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
    return this.addPhoto(productId, data, { from: { url, index } });
  }

  /**
   * Видео mp4 или mov ≤ 100 МБ и ≤ 60 с (ТЗ §7.3). Ролик, который откроет любой телефон, готов сразу; остальные преобразует
   * фоновая задача, и до этого покупатели их не видят. Постер — тоже в ней.
   */
  async addVideo(productId: string, file: string, mediaId?: string): Promise<ProductMedia> {
    const { size } = await stat(file);
    if (size > MAX_VIDEO_MB * 1048576) throw new BadRequestException({ message: `Видео больше ${MAX_VIDEO_MB} МБ` });
    const counts = await this.countMedia(productId);
    // Ролик, который не вышел, места не занимает: покупатели его не увидят, а убранный из формы он лежит здесь до решения модератора
    const failed = await this.prisma.productMedia.count({ where: { productId, videoState: 'failed' } });
    if (counts.video - failed >= MAX_VIDEOS) throw new BadRequestException({ message: `Не больше ${MAX_VIDEOS} видео` });
    const info = await readVideo(file).catch((e: Error) => {
      if (e instanceof UnplayableVideo) throw new BadRequestException({ message: 'Не удалось прочитать видео. Нужен файл mp4 или mov.' });
      this.logger.error(`Видео для ${productId} не проверено: ${e.message}`);
      throw new ServiceUnavailableException({ message: 'Сервер сейчас занят и не смог проверить видео. Загрузите его ещё раз через несколько минут.' });
    });
    if (!info) throw new BadRequestException({ message: 'В файле нет видео. Нужен mp4 или mov с видеодорожкой.' });
    if (info.durationS > MAX_VIDEO_SECONDS + 0.5) throw new BadRequestException({ message: `Видео длиннее ${MAX_VIDEO_SECONDS} секунд` });
    const large = tooLarge(info);
    if (large) throw new BadRequestException({ message: large });
    const { width, height } = info.video;
    const id = mediaId ?? randomUUID();
    const key = `public/products/${productId}/${randomUUID()}.${info.mov ? 'mov' : 'mp4'}`;
    await this.storage.putFile(key, file);
    const create = this.prisma.productMedia.create({
      data: {
        id, productId, type: 'video', storageKey: key, position: 200 + counts.video, durationS: info.durationS, width, height, sizeBytes: size,
        videoState: planOf(info).ready ? 'ready' : 'processing',
      },
    });
    const media = await create.catch(async (e) => {
      await this.deleteFiles({ type: 'video', storageKey: key, posterKey: null });
      return this.twin(e, { productId, id });
    });
    // Видео уже сохранено: ошибка здесь заставила бы загружать его второй раз. Непоставленную задачу найдёт sweepVideos
    await this.queueVideo(id);
    return media;
  }

  /** Повтор — через пять минут: если памяти не хватило из-за большого импорта, к этому времени она освободится */
  private queueVideo(mediaId: string) {
    return this.jobs.enqueue(VIDEO_JOB, { mediaId }, { once: mediaId, backoffMs: 5 * 60_000 }).catch((e: Error) => this.logger.error(`Видео ${mediaId}: ${e.message}`));
  }

  /**
   * Ролики, работа над которыми не закончена: загруженные до появления проверки, те, чья задача потерялась или не удалась из-за сбоя
   * сервера, и готовые без постера. Понемногу и от новых к старым — свежая загрузка не ждёт, пока преобразуются все прежние.
   */
  async sweepVideos() {
    await this.cleanUploads();
    const rows = await this.prisma.productMedia.findMany({
      where: { type: 'video', OR: [{ videoState: null }, { videoState: 'processing' }, { videoState: 'ready', posterKey: null }] },
      orderBy: { createdAt: 'desc' },
      select: { id: true, productId: true, storageKey: true, videoState: true },
    });
    let free = 10;
    for (const m of rows) {
      const tries = await this.redis.cacheGet<Tries>(triesKey(m.id));
      if (tries && Date.now() - tries.at < TRIES_PAUSE_MS) continue;
      if (!tries || tries.count < MAX_TRIES) {
        await this.queueVideo(m.id);
        if (!--free) break;
      } else if (m.videoState === 'processing') {
        // Прежний ролик (null) покупатели уже видят — его просто оставляем как есть
        await this.giveUp(m, `сервер не справился, попыток: ${tries.count}`, 'Сервер несколько раз пробовал его подготовить и не справился.');
      }
    }
  }

  private async prepareVideo(mediaId: string) {
    const found = await this.prisma.productMedia.findUnique({ where: { id: mediaId } });
    if (found?.type !== 'video' || found.videoState === 'failed' || (found.videoState === 'ready' && found.posterKey)) return;
    // До начала работы, а не после неудачи: ролик, на котором останавливается весь API, до неудачи не доходит
    const tries = await this.redis.cacheGet<Tries>(triesKey(mediaId));
    await this.redis.cacheSet(triesKey(mediaId), { count: (tries?.count ?? 0) + 1, at: Date.now() } satisfies Tries, TRIES_TTL_S);
    const media = found.videoState === 'ready' ? found : await this.makePlayable(found);
    if (!media || media.posterKey) return;
    try {
      const posterKey = await this.makePoster(this.storage.localPath(media.storageKey), media);
      await this.prisma.productMedia.updateMany({ where: { id: mediaId }, data: { posterKey } });
    } catch (e) {
      this.logger.error(`Постер для ${mediaId}: ${(e as Error).message}`);
      throw e;
    }
  }

  /**
   * Проверить ролик и, если нужно, преобразовать. Исходный файл остаётся на месте, пока не готов новый: у нового свой адрес, потому что
   * прежний браузеры запомнили навсегда. null — ролика больше нет или файл не годится. Сбой сервера — ошибка: ролик остаётся каким был,
   * прежний покупатели по-прежнему видят.
   */
  private async makePlayable(media: ProductMedia): Promise<ProductMedia | null> {
    const source = this.storage.localPath(media.storageKey);
    // В папке загрузок: недоделанное из-за перезапуска уберёт cleanUploads в sweepVideos, когда файлу исполнится час
    const out = join(uploadDir, `${randomUUID()}.mp4`);
    const written: string[] = [];
    try {
      const info = await readVideo(source);
      if (!info) throw new UnplayableVideo('нет видеодорожки');
      if (planOf(info).ready) return await this.switchVideo(media, { videoState: 'ready' });
      const large = tooLarge(info);
      if (large) throw new UnplayableVideo(large, `${large}.`);
      await convertVideo(source, out, info);
      const made = await readVideo(out);
      if (!made || !planOf(made).ready) throw new UnplayableVideo('преобразованный файл всё равно не подходит');

      const storageKey = `public/products/${media.productId}/${randomUUID()}.mp4`;
      written.push(storageKey);
      await this.storage.putFile(storageKey, out);
      // Без постера ролик работает: его сделает prepareVideo следом
      const posterKey = media.posterKey ?? (await this.makePoster(out, { storageKey, durationS: made.durationS }).catch(() => null));
      if (posterKey && !media.posterKey) written.push(posterKey);
      const next = await this.switchVideo(media, {
        storageKey, posterKey, videoState: 'ready', durationS: made.durationS, width: made.video.width, height: made.video.height, sizeBytes: (await stat(out)).size,
      });
      if (!next) return null;
      written.length = 0;
      await this.storage.remove(media.storageKey).catch((e: Error) => this.logger.warn(`прежний файл ${media.storageKey} не удалён: ${e.message}`));
      return next;
    } catch (e) {
      if (!(e instanceof UnplayableVideo)) throw e;
      await this.giveUp(media, e.message, e.why);
      return null;
    } finally {
      await rm(out, { force: true });
      // Ролик убрали, пока он преобразовывался, или запись не удалась: новый файл никому не принадлежит
      for (const key of written) await this.storage.remove(key);
    }
  }

  /** Покупатели этот ролик не увидят. Поставщик со страницы товара обычно уже ушёл — сообщаем ему; why — причина, понятная ему */
  private async giveUp(media: VideoFile, reason: string, why: string) {
    this.logger.warn(`Видео ${media.id} не преобразовано: ${reason}`);
    if (!(await this.switchVideo(media, { videoState: 'failed' }))) return;
    // Поставщик его уже убрал, и правка ждёт модератора: просить убрать нечего
    const rev = await this.prisma.productRevision.findFirst({ where: { productId: media.productId, status: 'pending' }, select: { data: true } });
    if ((rev?.data as unknown as RevisionData | undefined)?.media.removed.includes(media.id)) return;
    const product = await this.prisma.product.findUnique({ where: { id: media.productId }, select: { supplierId: true, title: true } });
    if (!product) return;
    await this.notifications.notify(product.supplierId, 'moderation', {
      title: `Видео товара «${product.title}» не удалось обработать`,
      body: `${why} Покупатели его не видят. Уберите его в карточке товара и загрузите другой файл.`,
      link: `/supplier/products/${media.productId}`,
    });
  }

  /**
   * Замок — общий с сохранением карточки и решениями модератора: файлы на удаление они читают под ним, и новый файл не останется
   * без записи. null — ролик за это время убрали или им уже занялся другой процесс
   */
  private async switchVideo(media: VideoFile, data: Partial<ProductMedia>): Promise<ProductMedia | null> {
    const [next] = await retryDeadlock(() => this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM products WHERE id = ${media.productId}::uuid FOR NO KEY UPDATE`;
      return tx.productMedia.updateManyAndReturn({ where: { id: media.id, storageKey: media.storageKey, videoState: media.videoState }, data });
    }));
    return next ?? null;
  }

  /** Кадр из начала ролика. Ответ — ключ постера */
  private async makePoster(file: string, { storageKey, durationS }: Pick<ProductMedia, 'storageKey' | 'durationS'>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'aesc-'));
    try {
      const out = join(dir, 'poster.png');
      const at = Math.min(1, (durationS ?? 1) / 2).toFixed(2);
      await run('ffmpeg', ['-v', 'error', '-ss', at, '-i', file, '-frames:v', '1', '-y', out], { timeout: 30_000 });
      const posterKey = storageKey.replace(/\.\w+$/, '_poster.webp');
      await this.storage.put(posterKey, await sharp(await readFile(out)).resize({ width: 1200, height: 1200, fit: 'inside' }).webp({ quality: 80 }).toBuffer());
      return posterKey;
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
