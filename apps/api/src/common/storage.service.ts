import { Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { config } from '../config';
import { IMAGE_WIDTHS, type ImageSet, THUMB_WIDTH, CARD_WIDTHS, thumbOf, variantKey } from './image-keys';
import { formatOf } from './images';
import { PHOTO_HEAD, PhotoUnreadable, decryptPhoto, encryptPhoto, keyIdOf } from './photo-crypto';

/** Фото покупателей: `private/profiles/<покупатель>/<фото>.webp` */
export const BUYER_PHOTOS = 'private/profiles';
const isBuyerPhoto = (key: string) => key.startsWith(`${BUYER_PHOTOS}/`);
/** Ключ у всех фото общий: когда он не подходит, не открывается ни одно, и сообщение о каждом показе ничего не добавит */
const UNREADABLE_EVERY_MS = 3_600_000;

/**
 * Хранилище файлов. Ключи `public/...` отдаются наружу через /api/files,
 * `private/...` (фото покупателей, файлы импорта) — никогда (ТЗ §10, §11).
 * Фото покупателей на диске зашифрованы (PHOTO_KEYS). Решает папка, а не тот, кто сохраняет: положить туда открытый файл
 * через этот сервис нельзя, а read возвращает обычную картинку.
 * В dev — локальный диск (STORAGE_DRIVER=local); драйвер S3 — до запуска (E6-02).
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger('Storage');
  private unreadableAt = 0;
  readonly root = resolve(process.env.STORAGE_LOCAL_DIR ?? './.storage');

  /** Кому сказать, что фото не открывается, — не чаще раза в час. Ставит PrivacyService */
  onUnreadable?: (reason: string) => void;

  private path(key: string): string {
    // Без пустых частей и «.»: у файла ровно один адрес, и по нему решается, шифровать ли содержимое
    if (!/^(public|private)(\/[\w-][\w.-]*)+$/.test(key) || key.includes('..')) throw new Error(`Недопустимый ключ ${key}`);
    const full = resolve(this.root, key);
    if (!full.startsWith(this.root + sep)) throw new Error(`Ключ вне хранилища: ${key}`);
    return full;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const bytes = isBuyerPhoto(key) ? this.encrypt(key, data) : data;
    await this.write(key, (tmp) => writeFile(tmp, bytes));
  }

  private encrypt(key: string, photo: Buffer): Buffer {
    const [current] = config.photoKeys;
    if (current) return encryptPhoto(key, photo, current);
    this.logger.error('PHOTO_KEYS не задан: фото покупателя не сохранено');
    throw new ServiceUnavailableException({ message: 'Загрузка фото временно недоступна. Попробуйте позже.' });
  }

  private async write(key: string, fill: (tmp: string) => Promise<void>): Promise<void> {
    const full = this.path(key);
    await mkdir(dirname(full), { recursive: true });
    await this.swap(full, fill, (replace) => replace());
  }

  /** Через временный файл: параллельный запрос не получит недописанную копию. ready решает, ставить ли готовый файл на место */
  private async swap(full: string, fill: (tmp: string) => Promise<void>, ready: (replace: () => Promise<void>) => Promise<void>): Promise<void> {
    const tmp = `${full}.${randomUUID()}.tmp`;
    try {
      await fill(tmp);
      await ready(() => rename(tmp, full));
    } finally {
      // Диск заполнен: недописанный файл занял бы последнее место и попал в бэкап
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  /** Положить готовый файл с диска, не читая его в память (фото покупателя — читая: его надо зашифровать) */
  async putFile(key: string, source: string): Promise<void> {
    if (isBuyerPhoto(key)) return this.put(key, await readFile(source));
    await this.write(key, (tmp) => copyFile(source, tmp));
  }

  async read(key: string): Promise<Buffer> {
    const data = await readFile(this.path(key));
    // Открытое фото — загруженное до появления шифрования или вернувшееся из старой копии: его закроет photos-encrypt.ts
    if (!isBuyerPhoto(key) || formatOf(data) === 'webp') return data;
    return decryptPhoto(key, data, config.photoKeys);
  }

  /** Содержимое файла для ответа: файла уже нет или фото не расшифровать — 404, а не ошибка сервера на каждый показ */
  async readOr404(key: string): Promise<Buffer> {
    try {
      return await this.read(key);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFoundException();
      if (!(e instanceof PhotoUnreadable)) throw e;
      this.reportUnreadable(e.message);
      throw new NotFoundException({ message: 'Фото сейчас не открывается. Попробуйте позже или загрузите его заново.' });
    }
  }

  private reportUnreadable(reason: string) {
    if (Date.now() - this.unreadableAt < UNREADABLE_EVERY_MS) return;
    this.unreadableAt = Date.now();
    this.onUnreadable?.(reason);
  }

  /**
   * Закрыть текущим ключом фото, которое лежит открытым или закрыто прежним. Новый файл ставится на место, только когда
   * записан на диск, прочитан обратно и совпал: ошибка или остановка на полпути оставляют прежний файл как был.
   * ready — последнее слово за вызывающим: пока шла работа, владелец мог удалить фото, и замена вернула бы его.
   */
  async reencrypt(key: string, ready: (replace: () => Promise<void>) => Promise<void>): Promise<void> {
    const full = this.path(key);
    const [current] = config.photoKeys;
    if (!isBuyerPhoto(key) || !current || keyIdOf(await headOf(full)) === current.id) return;
    const photo = await this.read(key);
    const fill = async (tmp: string) => {
      await writeFile(tmp, encryptPhoto(key, photo, current), { flush: true });
      if (!decryptPhoto(key, await readFile(tmp), config.photoKeys).equals(photo)) throw new Error('записанный файл не совпал с исходным');
    };
    await this.swap(full, fill, ready);
  }

  /** Есть ли такой файл. Папка файлом не считается: чтение папки заканчивается ошибкой */
  async exists(key: string): Promise<boolean> {
    return stat(this.path(key)).then(
      (s) => s.isFile(),
      () => false,
    );
  }

  async hasDir(key: string): Promise<boolean> {
    return stat(this.path(key)).then(
      (s) => s.isDirectory(),
      () => false,
    );
  }

  /** Путь к файлу для внешних программ. У фото покупателя там зашифрованный файл: картинку отдаёт только read */
  localPath(key: string): string {
    return this.path(key);
  }

  async remove(key: string | null | undefined): Promise<void> {
    if (key) await rm(this.path(key), { force: true });
  }

  /** Папка целиком: все файлы одного товара, импорта или профиля */
  async removeDir(key: string): Promise<void> {
    await rm(this.path(key), { recursive: true, force: true });
  }

  publicUrl(key: string | null | undefined): string | null {
    return key?.startsWith('public/') ? `/api/files/${key.slice('public/'.length)}` : null;
  }

  /**
   * Набор размеров для srcset (фото товара в галерее, обложки статей и подборок). width/height — размеры исходника,
   * если известны: копия не шире исходника, и в srcset пишется её настоящая ширина.
   */
  imageSet(key: string | null | undefined, width?: number | null, height?: number | null): ImageSet | null {
    const url = this.publicUrl(key);
    if (!url || !key) return null;
    if (!key.endsWith('.webp')) return { src: url, srcSet: '', width: width ?? null, height: height ?? null };
    const seen = new Set<number>();
    const parts: string[] = [];
    for (const w of IMAGE_WIDTHS) {
      const real = width ? Math.min(w, width) : w;
      if (seen.has(real)) continue;
      seen.add(real);
      parts.push(`${this.publicUrl(variantKey(key, w))} ${real}w`);
    }
    return { src: this.publicUrl(variantKey(key, 640))!, srcSet: parts.join(', '), width: width ?? null, height: height ?? null };
  }

  /** Набор для карточки товара: копия превью 320 px и само превью (кадрировано под карточку, 600–640 px). key — ключ оригинала фото. */
  cardSet(key: string | null | undefined): ImageSet | null {
    if (!key?.startsWith('public/') || !key.endsWith('.webp')) return null;
    const thumb = thumbOf(key);
    const parts = [...CARD_WIDTHS.map((w) => `${this.publicUrl(variantKey(thumb, w))} ${w}w`), `${this.publicUrl(thumb)} ${THUMB_WIDTH}w`];
    return { src: this.publicUrl(thumb)!, srcSet: parts.join(', '), width: null, height: null };
  }

  static join(...parts: string[]): string {
    return join(...parts).split(sep).join('/');
  }
}

/** Начало файла — без чтения всего фото */
async function headOf(path: string): Promise<Buffer> {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(PHOTO_HEAD), 0, PHOTO_HEAD, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}
