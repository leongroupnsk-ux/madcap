import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** Имя ключа записано в начале каждого файла: после смены ключа по нему видно, чем закрыто фото */
export type PhotoKey = { id: string; secret: Buffer };

/** Фото не открылось: нет нужного ключа, ключ не тот или файл испорчен. Текст — для журнала, покупателю он ничего не скажет */
export class PhotoUnreadable extends Error {}

/** Знак зашифрованного фото и версия формата. Дальше — длина имени ключа, имя, одноразовое число, само фото и его печать */
const MAGIC = Buffer.from('MKPH\x01', 'latin1');
const NONCE = 12;
const TAG = 16;
const KEY_ID = /^[a-z0-9-]{1,16}$/;
/** Столько байтов с начала файла хватает, чтобы узнать, чем он закрыт */
export const PHOTO_HEAD = MAGIC.length + 1 + 16;

/** PHOTO_KEYS: «имя:ключ» через запятую. Первым закрываются новые фото, остальными открываются прежние. Сами ключи в текст ошибки не попадают */
export function parsePhotoKeys(value: string): PhotoKey[] {
  const keys = value.split(',').map((item) => {
    const [, id, secret] = /^([^:]*):([A-Za-z0-9+/]{43}=)$/.exec(item) ?? [];
    if (!id || !secret || !KEY_ID.test(id)) throw new Error('PHOTO_KEYS: нужно «имя:ключ», несколько — через запятую без пробелов. Имя — до 16 строчных латинских букв, цифр и дефисов, ключ — вывод команды openssl rand -base64 32');
    return { id, secret: Buffer.from(secret, 'base64') };
  });
  const unique = (values: string[]) => new Set(values).size === values.length;
  if (!unique(keys.map((k) => k.id)) || !unique(keys.map((k) => k.secret.toString('hex')))) throw new Error('PHOTO_KEYS: имена и сами ключи не должны повторяться');
  return keys;
}

const headOf = (id: string) => Buffer.concat([MAGIC, Buffer.from([id.length]), Buffer.from(id)]);

/** Имя ключа, которым закрыт файл; null — это не зашифрованное фото. Достаточно первых PHOTO_HEAD байтов */
export function keyIdOf(file: Buffer): string | null {
  if (!file.subarray(0, MAGIC.length).equals(MAGIC)) return null;
  const at = MAGIC.length + 1;
  const id = file.toString('latin1', at, at + (file[MAGIC.length] ?? 0));
  return KEY_ID.test(id) ? id : null;
}

/** AES-256-GCM. Печать считается и от адреса файла в хранилище: файл, положенный под чужим именем, не откроется */
export function encryptPhoto(key: string, photo: Buffer, { id, secret }: PhotoKey): Buffer {
  const head = headOf(id);
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv('aes-256-gcm', secret, nonce, { authTagLength: TAG });
  cipher.setAAD(Buffer.concat([head, Buffer.from(key)]));
  return Buffer.concat([head, nonce, cipher.update(photo), cipher.final(), cipher.getAuthTag()]);
}

export function decryptPhoto(key: string, file: Buffer, keys: PhotoKey[]): Buffer {
  const id = keyIdOf(file);
  if (!id) throw new PhotoUnreadable('файл повреждён');
  const secret = keys.find((k) => k.id === id)?.secret;
  if (!secret) throw new PhotoUnreadable(`в PHOTO_KEYS нет ключа «${id}»`);
  const head = headOf(id);
  const at = head.length + NONCE;
  try {
    const decipher = createDecipheriv('aes-256-gcm', secret, file.subarray(head.length, at), { authTagLength: TAG });
    decipher.setAAD(Buffer.concat([head, Buffer.from(key)]));
    decipher.setAuthTag(file.subarray(-TAG));
    return Buffer.concat([decipher.update(file.subarray(at, -TAG)), decipher.final()]);
  } catch {
    throw new PhotoUnreadable(`ключ «${id}» в PHOTO_KEYS не тот или файл повреждён`);
  }
}
