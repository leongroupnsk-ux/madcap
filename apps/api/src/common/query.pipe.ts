import type { ArgumentMetadata, PipeTransform } from '@nestjs/common';

/**
 * Повтор параметра в адресе (?q=a&q=b) приходит массивом, а метод ждёт одно значение: берём первое, как в каталоге (catalog-query).
 * Тип параметра не смотрим: у записи `q = ''` его в метаданных нет. data — имя параметра; весь запрос сразу (@Query() без имени) не трогаем.
 */
export class QueryTextPipe implements PipeTransform {
  transform(value: unknown, { type, data }: ArgumentMetadata): unknown {
    return type === 'query' && data && Array.isArray(value) ? value[0] : value;
  }
}
