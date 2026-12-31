import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';
import type { Request } from 'express';
import { explainTooBig } from '../common/upload';
import { ErrorAlertsService, routeOf } from './error-alerts.service';

/** Ошибки разбора тела (http-errors: 400, 413, 415) — не HttpException; Nest отвечает их кодом statusCode, так же считаем и мы */
function clientErrorStatus(e: unknown): number {
  const code = (e as { statusCode?: unknown } | null)?.statusCode;
  return typeof code === 'number' ? code : 500;
}

/**
 * Все ошибки API проходят через стандартный обработчик Nest (ответ и лог те же), а сбои — непойманные исключения
 * и ответы 5xx — дополнительно уходят в ErrorAlertsService. Ошибки клиента (4xx) и оборванные им запросы (закрыл
 * страницу во время загрузки фото) — не сбой, о них не сообщается.
 */
@Catch()
export class ErrorAlertsFilter extends BaseExceptionFilter {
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
    super.catch(explainTooBig(exception, req), host);
  }
}
