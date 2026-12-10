#!/usr/bin/env bash
# Резервная копия PostgreSQL окружения Docker Compose (§33.3).
#
#   pnpm db:backup                      # → backups/tournament_betting-<UTC-время>.dump
#   BACKUP_DIR=/secure/place pnpm db:backup
#
# pg_dump выполняется в контейнере postgres от имени владельца схемы (сокет внутри
# контейнера, пароль не передаётся в командной строке). Формат custom (-Fc): сжатый,
# восстанавливается pg_restore, в том числе выборочно. Права (GRANT ролям API и Worker)
# входят в дамп; сами роли общие для кластера и в дамп не входят — scripts/restore.sh
# создаёт их при восстановлении.
#
# Копия считается проверенной только после восстановления (scripts/restore.sh): этот скрипт
# проверяет лишь, что файл читается pg_restore. Дамп содержит хеши паролей и сессии
# пользователей: храните его зашифрованным и с ограниченным доступом.
set -euo pipefail

cd "$(dirname "$0")/.."

BACKUP_DIR="${BACKUP_DIR:-backups}"
SERVICE="${POSTGRES_SERVICE:-postgres}"

if ! docker compose ps --status running --services | grep -qx "$SERVICE"; then
  echo "PostgreSQL service '$SERVICE' is not running: docker compose up -d --wait $SERVICE" >&2
  exit 1
fi

umask 077
mkdir -p "$BACKUP_DIR"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
target="$BACKUP_DIR/tournament_betting-$timestamp.dump"
partial="$target.partial"
trap 'rm -f "$partial"' EXIT

echo "Dumping the database to $target"
docker compose exec -T "$SERVICE" sh -c \
  'exec pg_dump --format=custom --compress=6 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"' \
  >"$partial"

# Обрезанный или пустой файл не должен выглядеть готовой копией.
if ! docker compose exec -T "$SERVICE" pg_restore --list >/dev/null <"$partial"; then
  echo "The dump cannot be read by pg_restore: backup failed" >&2
  exit 1
fi

mv "$partial" "$target"
trap - EXIT
echo "Backup written: $target ($(wc -c <"$target") bytes)"
echo "Verify it with a restore drill: pnpm db:restore $target"
