import type { IncomingMessage } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import { QueryTextPipe } from './common/query.pipe';

/** Общая настройка приложения — для main.ts и e2e-тестов. */
export function setupApp(app: INestApplication): void {
  const express = app as NestExpressApplication;
  // Адрес покупателя (лимиты на IP, учёт просмотров) берётся из X-Forwarded-For. В проде запрос идёт Caddy → сайт
  // (Next.js) → API по внутренней сети docker (172.16.0.0/12), поэтому доверенные прокси — loopback и частные сети.
  // С одним loopback req.ip у всех покупателей был адресом контейнера сайта, и лимиты «на IP» становились общими
  // на весь сайт: после 120 просмотров товаров за 10 минут расчёт доставки отвечал 429 всем (docs/LOAD.md).
  // Подменить адрес снаружи нельзя: Caddy заменяет пришедший X-Forwarded-For настоящим адресом клиента, а порты
  // сайта и API наружу не опубликованы.
  express.set('trust proxy', 'loopback, uniquelocal');
  express.disable('x-powered-by');
  // Обычных 100 КБ не хватает карточке с двумя сотнями вариантов: форма присылает и то, что в ней было, и то, что стало.
  // Остальным адресам предел прежний
  const card = (req: IncomingMessage) => /^\/api\/supplier\/products(\/|$)/.test(req.url ?? '') && /^application\/json\b/i.test(req.headers['content-type'] ?? '');
  express.useBodyParser('json', { limit: '1mb', type: card });
  express.useBodyParser('json');
  // Нулевой байт в адресе PostgreSQL не принимает, и запрос заканчивался ответом 500 и сообщением о сбое
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (/%00/.test(req.url)) res.status(400).json({ statusCode: 400, message: 'Некорректный адрес запроса' });
    else next();
  });
  app.use(cookieParser());
  app.useGlobalPipes(new QueryTextPipe());
  app.setGlobalPrefix('api');
}
