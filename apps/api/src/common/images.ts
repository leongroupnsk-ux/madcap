import { BadRequestException } from '@nestjs/common';
import sharp, { type Metadata, type Sharp } from 'sharp';
import { HEIC_UNREADABLE, MAX_PIXELS_HEIC, decodeHeic } from './heic';

/** Предел разрешения: снимок телефона в режиме 64 Мп проходит. По умолчанию sharp принимает 268 Мп — это до 1,5 ГБ памяти на файл. */
const MAX_PIXELS = 65_000_000;
/** AVIF распаковывается целиком и в несколько раз дороже остальных форматов */
const MAX_PIXELS_AVIF = 16_000_000;
/** Одновременных обработок: каждая держит в памяти распакованную картинку */
const SLOTS = 2;
// SVG — программа рисования: крошечный файл может считаться часами; его загрузчик выключен совсем
sharp.block({ operation: ['VipsForeignLoadSvg'] });

export type FileFormat = 'jpeg' | 'png' | 'webp' | 'gif' | 'tiff' | 'avif' | 'heic' | 'mp4' | 'mov';
const HEIF_BRANDS = /^(hei[cxms]|hev[cxms]|mif[12]|msf1|miaf|avi[fs])$/;

/**
 * Формат по содержимому: типу от браузера верить нельзя — Windows шлёт HEIC без типа. MP4 и HEIF — один контейнер, их
 * различают марки. HEIC от AVIF отличает описание кодека: марка у них бывает общая (mif1). Первых байтов файла хватает,
 * чтобы отличить фото от видео, но не HEIC от AVIF.
 */
export function formatOf(data: Buffer): FileFormat | null {
  const text = (from: number, to: number) => data.toString('latin1', from, to);
  if (text(0, 3) === '\xff\xd8\xff') return 'jpeg';
  if (text(0, 8) === '\x89PNG\r\n\x1a\n') return 'png';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'webp';
  if (text(0, 4) === 'GIF8') return 'gif';
  if (text(0, 4) === 'II*\0' || text(0, 4) === 'MM\0*') return 'tiff';
  if (text(4, 8) !== 'ftyp') return null;
  const brands = [text(8, 12)];
  for (let i = 16; i + 4 <= Math.min(data.readUInt32BE(0), data.length, 256); i += 4) brands.push(text(i, i + 4));
  // «qt» — MOV: так снимает iPhone
  if (!brands.some((b) => HEIF_BRANDS.test(b))) return brands[0] === 'qt  ' ? 'mov' : 'mp4';
  const meta = metaBox(data);
  return meta?.includes('hvcC') && !meta.includes('av1C') ? 'heic' : 'avif';
}

function metaBox(data: Buffer): Buffer | null {
  for (let at = 0; at + 16 <= data.length; ) {
    let size = data.readUInt32BE(at);
    // 1 — длина записана дальше восемью байтами, 0 — блок до конца файла
    if (size === 1) size = Number(data.readBigUInt64BE(at + 8));
    else if (size === 0) size = data.length - at;
    if (data.readUInt32BE(at + 4) === 0x6d657461) return data.subarray(at, at + size);
    if (size < 8) return null;
    at += size;
  }
  return null;
}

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
export async function withImage<T>(input: Buffer, notImage: string, work: (img: Sharp, meta: Metadata) => Promise<T>): Promise<T> {
  const format = formatOf(input);
  const heic = format === 'heic';
  const refuse = () => new BadRequestException({ message: heic ? HEIC_UNREADABLE : notImage });
  if (!format || format === 'mp4' || format === 'mov') throw refuse();
  // metadata() читает только заголовок; предел здесь снят, чтобы назвать причину отказа, а не «не картинка»
  const meta = await sharp(input, { limitInputPixels: false }).metadata().catch(() => {
    throw refuse();
  });
  const pixels = (meta.width ?? 0) * (meta.height ?? 0);
  const max = heic ? MAX_PIXELS_HEIC : format === 'avif' ? MAX_PIXELS_AVIF : MAX_PIXELS;
  if (pixels > max) throw new BadRequestException({ message: `Слишком большое разрешение: ${Math.round(pixels / 1e6)} Мп, можно до ${max / 1e6} Мп` });
  // Сначала очередь декодера, потом место: наоборот два HEIC заняли бы оба места, и за ними встали бы все остальные фото
  const source = heic ? await decodeHeic(input, meta.icc) : input;
  return slot(async () => {
    try {
      return await work(sharp(source, { failOn: 'error', limitInputPixels: MAX_PIXELS }).rotate(), meta);
    } catch (e) {
      throw e instanceof BadRequestException ? e : refuse();
    }
  });
}

/** Фото покупателя, отзыва или обложка: поворот по EXIF, WebP до 1600 px; метаданные (EXIF, геометки) sharp не переносит */
export function photoToWebp(input: Buffer, notImage: string): Promise<Buffer> {
  return withImage(input, notImage, (img) => img.resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer());
}
