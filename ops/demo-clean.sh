#!/usr/bin/env bash
# Демо-данные на сервере: проверить и удалить одной командой.
#
#   ops/demo-clean.sh                             # только проверка: что есть и можно ли удалить
#   ops/demo-clean.sh --yes [--with-test-orders]  # копия базы и файлов, удаление, проверка результата
#
# Код выхода 0 — демо-данных нет. Копию делает ops/backup-cron.sh: не получилась — ничего не удаляется. Хранилище вне
# сервера ещё не настроено — ALLOW_LOCAL_ONLY=1 ops/demo-clean.sh --yes, копия останется на этом же диске.
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/aesculap}"
OPS="$(cd "$(dirname "$0")" && pwd)"
run() { docker compose -f "$APP_DIR/docker-compose.prod.yml" --env-file "$APP_DIR/.env.production" exec -T api npx tsx scripts/demo-clean.ts "$@" </dev/null; }

if [[ " $* " != *" --yes "* ]]; then
  run "$@"
  exit
fi

code=0
run || code=$?
(( code == 1 )) || exit "$code"   # 0 — удалять нечего, 2 — проверка не удалась
"$OPS/backup-cron.sh"
run "$@"
