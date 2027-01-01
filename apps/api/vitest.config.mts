import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// Тесты стирают данные, поэтому работают только с базой, имя которой заканчивается на _test.
// По умолчанию — контейнеры проекта (docker-compose.dev.yml, `pnpm local:test`); в CI адреса задаются переменными.
const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgresql://aesculap:aesculap@localhost:55442/aesculap_test';
if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('Тесты стирают данные: имя базы в TEST_DATABASE_URL должно заканчиваться на _test');

// swc нужен, чтобы сохранялись метаданные декораторов для DI Nest.
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    env: {
      DATABASE_URL: databaseUrl,
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:56389/6',
      WEB_ORIGIN: 'http://localhost:4000',
      MAIL_DRIVER: 'console',
      JOBS_INLINE: '1',
      STOREFRONT_REQUIRE_PAYOUTS: 'true',
      REMOTE_FETCH_ALLOW_PRIVATE: '1',
      STORAGE_LOCAL_DIR: './.storage-test',
      DELIVERY_DRIVER: 'fake',
      PAYMENTS_DRIVER: 'fake',
      // Кэш каталога проверяется отдельным тестом; в остальных — свежие данные
      CATALOG_CACHE: 'off',
      // Рассылка без пауз между пачками; маленькая пачка, чтобы проверить переход между пачками
      NEWSLETTER_PAUSE_MS: '0',
      NEWSLETTER_BATCH: '2',
      // Контакты из .env разработчика добавили бы к письмам подпись; тесты, которым она нужна, задают её сами
      SUPPORT_EMAIL: '',
      SUPPORT_PHONE: '',
      SUPPORT_HOURS: '',
      OPERATOR_EMAIL: '',
    },
    include: ['test/**/*.test.ts'], fileParallelism: false, testTimeout: 20000 },
});
