import type { ArgumentMetadata, PipeTransform } from '@nestjs/common';

/** Повтор параметра в адресе (?q=a&q=b) приходит массивом, а метод ждёт строку или число: берём первое значение, как в каталоге (catalog-query) */
export class QueryTextPipe implements PipeTransform {
  transform(value: unknown, { type, metatype }: ArgumentMetadata): unknown {
    return type === 'query' && (metatype === String || metatype === Number) && Array.isArray(value) ? value[0] : value;
  }
}
