import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';

/**
 * Пределы формы с файлом — одни для всех загрузок. Без них число и размер текстовых полей не ограничены, и они копятся
 * в памяти, а имена вида a[1000000000] разворачиваются в массивы и занимают процесс. В наших формах — файл и до пяти
 * коротких полей с простыми именами.
 */
export const uploadLimits = (maxFileBytes: number): MulterOptions => ({
  limits: { fileSize: maxFileBytes, files: 1, fields: 5, parts: 6, fieldNameSize: 100, fieldSize: 1024, fieldNestingDepth: 0 } as MulterOptions['limits'],
});
