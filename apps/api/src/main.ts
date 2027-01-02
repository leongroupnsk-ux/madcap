import 'reflect-metadata';
import type { Server } from 'node:http';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { setupApp } from './bootstrap';
import { assertProductionConfig, config } from './config';
import { ErrorAlertsService } from './monitoring/error-alerts.service';

async function main() {
  assertProductionConfig();
  // Без адреса поддержки стартует только демо-стенд: контакты можно задать и в админке
  if (config.isProd && !config.support.email) new Logger('Config').warn('SUPPORT_EMAIL и OPERATOR_EMAIL пусты: пока контакты поддержки не заданы в админке, ссылок на неё нет');
  if (config.isProd && !config.photoKeys.length) new Logger('Config').warn('PHOTO_KEYS не задан: покупатели не могут загружать фото, остальное работает');
  const app = await NestFactory.create(AppModule);
  setupApp(app);
  app.enableShutdownHooks();
  // Caddy держит соединения с API открытыми до 60 с (ops/Caddyfile, keepalive). Сервер должен закрывать простаивающее
  // соединение позже прокси, иначе Caddy отправит запрос в соединение, которое Node уже закрыл (по умолчанию — 5 с).
  const server = app.getHttpServer() as Server;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  await app.listen(config.port);

  // Забытый await в одном запросе не должен останавливать магазин для всех (так Node делает по умолчанию): ошибка — в лог
  // и администратору. Непойманные исключения по-прежнему завершают процесс, docker его перезапускает.
  const alerts = app.get(ErrorAlertsService);
  const logger = new Logger('Process');
  process.on('unhandledRejection', (reason) => {
    const e = reason instanceof Error ? reason : new Error(String(reason));
    logger.error(`Необработанная ошибка: ${e.message}`, e.stack);
    void alerts.report({ source: 'api', where: 'необработанная ошибка', message: `${e.name}: ${e.message}` });
  });
}

void main();
