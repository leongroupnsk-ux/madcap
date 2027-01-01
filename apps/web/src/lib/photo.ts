/**
 * Что предлагает выбор файла. Расширения нужны Windows и Android: HEIC они отдают без типа. Safari при таком списке шлёт
 * исходный HEIC, а не JPEG, — поэтому перед отправкой файл проходит через preparePhoto.
 */
export const PHOTO_ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif';

/** Ролики товара: iPhone снимает в MOV. Расширения — для систем, которые отдают такой файл без типа */
export const VIDEO_ACCEPT = 'video/mp4,video/quicktime,.mp4,.mov';
export const isVideo = (file: File) => /^video\//i.test(file.type) || /\.(mp4|mov)$/i.test(file.name);

/** Предел API для фото анкеты, отзыва и обложки; у фото товара свой — MAX_PHOTO_MB */
export const PHOTO_MAX_MB = 10;
export const PHOTO_TOO_BIG = `Фото больше ${PHOTO_MAX_MB} МБ. Сделайте снимок в обычном режиме или отправьте скриншот.`;

const HEAVY = 5 * 1048576;

export const isHeic = (file: File) => /^image\/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name);

/** Полностью прозрачный рисунок */
function isBlank(canvas: HTMLCanvasElement): boolean {
  const small = document.createElement('canvas');
  small.width = small.height = 8;
  const ctx = small.getContext('2d')!;
  ctx.drawImage(canvas, 0, 0, 8, 8);
  return ctx.getImageData(0, 0, 8, 8).data.every((v, i) => i % 4 !== 3 || v === 0);
}

/**
 * HEIC и тяжёлые снимки уменьшаются прямо в браузере: iPhone и Mac открывают HEIC сами, и вместо 5–15 МБ уходит меньше
 * мегабайта, без геометки. Не вышло (Chrome и Firefox HEIC не читают) — уходит исходный файл, его разберёт сервер.
 */
export async function preparePhoto(file: File, maxSide = 2400): Promise<File> {
  const heic = isHeic(file);
  if (!heic && file.size <= HEAVY) return file;
  let bitmap: ImageBitmap | undefined;
  const canvas = document.createElement('canvas');
  try {
    // Поворот по EXIF: старый браузер, который этого не умеет, бросит ошибку — лучше исходный файл, чем лежащий на боку
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d')!;
    // Firefox с защитой от отпечатков отдаёт вместо холста шум — на пробном цвете это видно
    ctx.fillStyle = '#336699';
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    if (Math.abs(r - 0x33) + Math.abs(g - 0x66) + Math.abs(b - 0x99) > 12) return file;
    ctx.clearRect(0, 0, 1, 1);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    // Битый HEIC Safari открывает без ошибки, но пустым: вместо снимка ушёл бы белый лист. Пусть разбирается сервер
    if (heic && isBlank(canvas)) return file;
    // В JPEG нет прозрачности: без заливки прозрачный фон стал бы чёрным
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    // HEIC меняем и на файл побольше: JPEG покажет любой браузер, и сервер не займёт им свой единственный декодер
    if (!blob || (!heic && blob.size >= file.size)) return file;
    return new File([blob], `${file.name.replace(/\.[^.]*$/, '')}.jpg`, { type: 'image/jpeg' });
  } catch {
    return file;
  } finally {
    // Safari держит память холста до сборки мусора, и несколько снимков подряд упираются в его предел
    canvas.width = canvas.height = 0;
    bitmap?.close();
  }
}
