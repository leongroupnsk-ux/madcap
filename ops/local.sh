#!/usr/bin/env bash
# Локальный запуск проекта одной командой. База и Redis — в своих контейнерах (docker-compose.dev.yml).
#   pnpm local         база, миграции, демо-данные (если база пустая), затем сайт :4000 и API :4100
#   pnpm local:test    тестовая база, миграции и все тесты
#   pnpm local:db      только база, миграции и демо-данные, без запуска сайта
#   pnpm local:stop    остановить контейнеры (данные остаются)
# Нужны Docker (или OrbStack), Node 22+ и pnpm 10.
set -euo pipefail
cd "$(dirname "$0")/.."

PG=postgresql://aesculap:aesculap@localhost:55442
REDIS=redis://localhost:56389
C=(docker compose -f docker-compose.dev.yml)

say() { printf '\n→ %s\n' "$*"; }
die() { printf '\n%s\n' "$*" >&2; exit 1; }

services() {
  command -v docker >/dev/null || die 'Не найден Docker. Установите Docker Desktop или OrbStack и повторите.'
  docker info >/dev/null 2>&1 || die 'Docker установлен, но не запущен. Запустите его и повторите.'
  say 'База и Redis'
  "${C[@]}" up -d --wait
}

packages() {
  say 'Зависимости и общий пакет'
  pnpm install --frozen-lockfile
  pnpm --filter @aesculap/shared build
  pnpm --filter @aesculap/api exec prisma generate >/dev/null
}

sql() { "${C[@]}" exec -T postgres psql -U aesculap -d "$1" -tAc "$2"; }

prepare_dev() {
  if [ ! -f .env ]; then cp .env.example .env; echo 'Создан .env из .env.example'; fi
  # .env один на проект, а API, Prisma и сайт читают его из своей папки. Свой файл там, если он есть, не трогаем
  local app
  for app in api web; do [ -e "apps/$app/.env" ] || ln -sf ../../.env "apps/$app/.env"; done
  # Проверяем только адрес базы: чужая база на 5432 — частая причина «сайт не запускается»
  grep -q '^DATABASE_URL=.*localhost:55442/' .env || die "В .env указана другая база. Для запуска этой командой нужны строки:
DATABASE_URL=$PG/aesculap
REDIS_URL=$REDIS/5"
  # Переменная из терминала важнее .env: без этой строки миграции ушли бы в базу другого проекта
  export DATABASE_URL="$PG/aesculap" REDIS_URL="$REDIS/5"
  say 'Миграции'
  pnpm --filter @aesculap/api exec prisma migrate deploy
  if [ "$(sql aesculap 'SELECT count(*) FROM categories')" = 0 ]; then say 'Справочники'; pnpm db:seed; fi
  if [ "$(sql aesculap 'SELECT count(*) FROM products')" = 0 ]; then say 'Демо-данные'; pnpm db:demo; fi
}

case "${1:-dev}" in
  dev) services; packages; prepare_dev; say 'Сайт http://localhost:4000, API http://localhost:4100'; exec pnpm dev ;;
  db) services; packages; prepare_dev ;;
  test)
    services; packages
    [ -n "$(sql postgres "SELECT 1 FROM pg_database WHERE datname='aesculap_test'")" ] || sql postgres 'CREATE DATABASE aesculap_test' >/dev/null
    say 'Миграции тестовой базы'
    DATABASE_URL="$PG/aesculap_test" pnpm --filter @aesculap/api exec prisma migrate deploy
    say 'Тесты'
    TEST_DATABASE_URL="$PG/aesculap_test" TEST_REDIS_URL="$REDIS/6" pnpm test ;;
  stop) "${C[@]}" stop ;;
  *) die "Неизвестная команда: $1 (dev, db, test, stop)" ;;
esac
