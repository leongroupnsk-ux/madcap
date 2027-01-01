import { ArgumentsHost, Catch, HttpException, Logger } from '@nestjs/common';
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';
import type { Request } from 'express';
import { explainTooBig } from '../common/upload';
import { ErrorAlertsService, routeOf } from './error-alerts.service';

/** Ошибки разбора тела (http-errors: 400, 413, 415) — не HttpException; Nest отвечает их кодом statusCode, так же считаем и мы */
function clientErrorStatus(e: unknown): number {
  const code = (e as { statusCode?: unknown } | null)?.statusCode;
  return typeof code === 'number' ? code : 500;
}

/** Ответ на ошибку, о которой код ничего не сказал словами */
const PLAIN: Record<number, string> = { 403: 'Нет доступа', 404: 'Не найдено', 413: 'Слишком большой файл или запрос' };

/**
 * Экран показывает ответ как есть — на месте списка или карточки. Стандартные тексты Nest английские («Internal server error»,
 * «Not Found», «Validation failed (uuid is expected)»): меняем их на русские. Свои сообщения кода русские всегда и уходят без изменений.
 */
function inRussian(e: unknown, status: number): HttpException {
  if (e instanceof HttpException && /[а-яё]/i.test(e.message)) return e;
  return new HttpException({ statusCode: status, message: status >= 500 ? 'Сервер временно не отвечает. Попробуйте ещё раз.' : (PLAIN[status] ?? 'Некорректный адрес или запрос') }, status);
}

/**
 * Все ошибки API проходят через стандартный обработчик Nest (лог тот же, текст ответа — русский), а сбои — непойманные исключения
 * и ответы 5xx — дополнительно уходят в ErrorAlertsService. Ошибки клиента (4xx) и оборванные им запросы (закрыл
 * страницу во время загрузки фото) — не сбой, о них не сообщается.
 */
@Catch()
export class ErrorAlertsFilter extends BaseExceptionFilter {
  private readonly log = new Logger('ExceptionsHandler');

  constructor(
    private readonly alerts: ErrorAlertsService,
    adapterHost: HttpAdapterHost,
  ) {
    super(adapterHost.httpAdapter);
  }

  catch(exception: unknown, host: ArgumentsHost) {
    const status = exception instanceof HttpException ? exception.getStatus() : clientErrorStatus(exception);
    const req = host.getType() === 'http' ? host.switchToHttp().getRequest<Request>() : null;
    const aborted = req !== null && req.destroyed && !req.complete;
    if (status >= 500 && req && !aborted) {
      // Шаблон маршрута (/api/catalog/products/:slug), а не адрес: одинаковые ошибки на разных товарах — один вид
      const route = (req.route as { path?: string } | undefined)?.path ?? routeOf(req.originalUrl ?? req.url);
      const message = exception instanceof Error ? `${exception.name}: ${exception.message}` : String(exception);
      void this.alerts.report({ source: 'api', where: `${req.method} ${route}`, message });
    }
    // Стандартный обработчик пишет в лог только ошибки, которые видит сам, а мы передаём ему готовый ответ
    if (!(exception instanceof HttpException)) this.log.error(exception);
    super.catch(inRussian(explainTooBig(exception, req), status), host);
  }
}
