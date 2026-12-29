import { BadRequestException } from '@nestjs/common';
import sharp, { type Metadata, type Sharp } from 'sharp';

/** Предел разрешения: снимок телефона в режиме 64 Мп проходит. По умолчанию sharp принимает 268 Мп — это до 1,5 ГБ памяти на файл. */
const MAX_PIXELS = 65_000_000;
/** AVIF распаковывается целиком и в несколько раз дороже остальных форматов */
const MAX_PIXELS_AVIF = 16_000_000;
/** Одновременных обработок: каждая держит в памяти распакованную картинку */
const SLOTS = 2;
/** Растровые форматы. SVG — программа рисования: крошечный файл может считаться часами; его загрузчик выключен совсем */
const FORMATS = new Set(['jpeg', 'png', 'webp', 'heif', 'gif', 'tiff']);
sharp.block({ operation: ['VipsForeignLoadSvg'] });

let busy = 0;
const waiting: (() => void)[] = [];

async function slot<T>(work: () => Promise<T>): Promise<T> {
  // Освободившееся место передаётся первому в очереди напрямую, поэтому busy в этот момент не меняется
  if (busy < SLOTS) busy++;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else busy--;
  }
}

/**
 * Обработка картинки, которую прислал посетитель или поставщик: разрешение проверяется по заголовку файла до
 * распаковки, одновременно обрабатываются не больше двух. notImage — текст ошибки, если файл не картинка.
 */
export function withImage<T>(input: Buffer, notImage: string, work: (img: Sharp, meta: Metadata) => Promise<T>): Promise<T> {
  return slot(async () => {
    try {
      // metadata() читает только заголовок; предел здесь снят, чтобы назвать причину отказа, а не «не картинка»
      const meta = await sharp(input, { limitInputPixels: false }).metadata();
      if (!FORMATS.has(meta.format ?? '')) throw new BadRequestException({ message: notImage });
      const pixels = (meta.width ?? 0) * (meta.height ?? 0);
      const max = meta.format === 'heif' ? MAX_PIXELS_AVIF : MAX_PIXELS;
      if (pixels > max) throw new BadRequestException({ message: `Слишком большое разрешение: ${Math.round(pixels / 1e6)} Мп, можно до ${max / 1e6} Мп` });
      return await work(sharp(input, { failOn: 'error', limitInputPixels: MAX_PIXELS }).rotate(), meta);
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException({ message: notImage });
    }
  });
}

/** Фото покупателя, отзыва или обложка: поворот по EXIF, WebP до 1600 px; метаданные (EXIF, геометки) sharp не переносит */
export function photoToWebp(input: Buffer, notImage: string): Promise<Buffer> {
  return withImage(input, notImage, (img) => img.resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer());
}
