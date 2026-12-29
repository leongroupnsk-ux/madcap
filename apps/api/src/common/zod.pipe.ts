import { BadRequestException, PipeTransform } from '@nestjs/common';
import type { ZodType, z } from 'zod';

/** Символ с кодом 0 PostgreSQL в тексте не хранит: без проверки запись падала бы с ответом 500 */
function hasNul(data: unknown): boolean {
  const pending = [data];
  while (pending.length) {
    const v = pending.pop();
    if (typeof v === 'string') {
      if (v.includes('\0')) return true;
    } else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) pending.push(x);
  }
  return false;
}

/** Валидация тела запроса zod-схемой из @aesculap/shared; ошибки — по полям. */
export class ZodPipe<S extends ZodType> implements PipeTransform<unknown, z.infer<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.infer<S> {
    const result = this.schema.safeParse(value);
    if (result.success) {
      if (hasNul(result.data)) throw new BadRequestException({ message: 'Недопустимый символ в тексте' });
      return result.data;
    }
    const errors: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const key = issue.path.join('.') || '_';
      errors[key] ??= issue.message;
    }
    throw new BadRequestException({ message: 'Проверьте поля формы', errors });
  }
}
