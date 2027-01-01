import { BadGatewayException } from '@nestjs/common';

/**
 * Внешний сервис не ответил, ответил ошибкой сервера или мусором. Главное здесь — итог запроса неизвестен:
 * операция могла и выполниться. Повторять можно только с тем же ключом или после проверки.
 */
export class ExternalUnavailable extends BadGatewayException {
  constructor(
    message: string,
    readonly detail: string = message,
  ) {
    super({ message });
  }
}

/** Внешний сервис явно отказал: операция не выполнена. status — код ответа. */
export class ExternalRefused extends BadGatewayException {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly detail: string = message,
    /** Код ошибки из ответа, если сервис его сообщает */
    readonly code: string | null = null,
  ) {
    super({ message });
  }
}

/** Причина ошибки для журнала и карточки заказа: у исключений Nest текст для человека лежит в ответе */
export function reasonOf(e: unknown): string {
  if (e instanceof ExternalUnavailable || e instanceof ExternalRefused) return e.detail;
  return e instanceof Error ? e.message : String(e);
}

/** Столько недоступностей подряд — сервис лежит, а не споткнулся на одном запросе */
export const OUTAGE_STREAK = 3;

/**
 * Обход списка с запросами во внешний сервис. Каждый запрос ждёт ответа до 20 секунд, и при лежащем сервисе список из
 * сотен строк занимал бы очередь часами. Поэтому после трёх недоступностей подряд обход прекращается, остальное
 * сделает следующий запуск. Возвращает true, если список пройден целиком.
 */
export async function eachUntilOutage<T>(rows: T[], step: (row: T) => Promise<unknown>, onError: (row: T, e: Error) => void): Promise<boolean> {
  let streak = 0;
  for (const row of rows) {
    try {
      await step(row);
      streak = 0;
    } catch (e) {
      onError(row, e as Error);
      streak = e instanceof ExternalUnavailable ? streak + 1 : 0;
      if (streak >= OUTAGE_STREAK) return false;
    }
  }
  return true;
}
