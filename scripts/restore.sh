#!/usr/bin/env bash
# Проверочное восстановление резервной копии в ОТДЕЛЬНУЮ базу (restore drill, §33.3).
#
#   pnpm db:restore backups/tournament_betting-20261210T120000Z.dump [имя_базы]
#
# По умолчанию база — tournament_betting_restore_<UTC-время> на том же сервере PostgreSQL
# окружения Docker Compose. Рабочая база не меняется: восстановление в существующую базу
# или в базу POSTGRES_DB скрипт не выполняет.
#
# Шаги: проверка файла → роли процессов → новая база → pg_restore одной транзакцией →
# health checks данных → сверка журнала с рейтингом (scripts/reconcile.ts, dry-run) в
# одноразовом контейнере worker — той же версии приложения, что и окружение.
# SKIP_RECONCILE=1 пропускает сверку (например, если образ приложения не собран).
set -euo pipefail

cd "$(dirname "$0")/.."

SERVICE="${POSTGRES_SERVICE:-postgres}"
# pnpm 10 передаёт разделитель `--` в скрипт буквально: `pnpm db:restore -- <файл>`.
[[ "${1:-}" == "--" ]] && shift
dump="${1:-}"
if [[ -z "$dump" || ! -f "$dump" ]]; then
  echo "Usage: scripts/restore.sh <dump-file> [target-database]" >&2
  exit 1
fi
target="${2:-tournament_betting_restore_$(date -u +%Y%m%dT%H%M%SZ | tr 'A-Z' 'a-z')}"
if [[ ! "$target" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
  echo "Invalid database name '$target': use lowercase letters, digits and underscores" >&2
  exit 1
fi

if ! docker compose ps --status running --services | grep -qx "$SERVICE"; then
  echo "PostgreSQL service '$SERVICE' is not running: docker compose up -d --wait $SERVICE" >&2
  exit 1
fi

# psql в контейнере postgres от имени владельца схемы.
psql_in() {
  local database="$1"
  shift
  docker compose exec -T "$SERVICE" sh -c \
    'db="$1"; shift; exec psql --no-psqlrc --quiet --set ON_ERROR_STOP=on --username="$POSTGRES_USER" --dbname="$db" "$@"' \
    psql "$database" "$@"
}

main_db="$(docker compose exec -T "$SERVICE" sh -c 'printf %s "$POSTGRES_DB"')"
if [[ "$target" == "$main_db" ]]; then
  echo "Refusing to restore into the working database '$main_db'" >&2
  exit 1
fi
# Переменные psql подставляются только в скрипт из stdin, не в -c.
exists="$(psql_in postgres -tA -v db="$target" <<'SQL'
SELECT count(*) FROM pg_database WHERE datname = :'db';
SQL
)"
if [[ "$exists" != "0" ]]; then
  echo "Database '$target' already exists: choose another name or drop it first" >&2
  exit 1
fi

echo "Checking the dump"
docker compose exec -T "$SERVICE" pg_restore --list <"$dump" >/dev/null

# Роли процессов общие для кластера и в дамп не входят; без них GRANT из дампа не применятся.
psql_in postgres <<'SQL'
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['tournament_api_access', 'tournament_worker_access', 'tournament_app_access'] LOOP
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', role_name);
    END IF;
  END LOOP;
END
$$;
SQL

echo "Restoring into the new database '$target'"
psql_in postgres -v db="$target" <<'SQL'
SELECT format('CREATE DATABASE %I', :'db') \gexec
SQL
if ! docker compose exec -T "$SERVICE" sh -c \
  'exec pg_restore --single-transaction --exit-on-error --no-owner --username="$POSTGRES_USER" --dbname="$1"' \
  pg_restore "$target" <"$dump"; then
  echo "Restore failed; the partially created database '$target' is left for investigation" >&2
  exit 1
fi

echo "Health checks of '$target'"
psql_in "$target" <<'SQL'
\pset footer off
-- Все миграции применены полностью: иначе версия приложения несовместима с копией.
SELECT count(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied_migrations,
       count(*) FILTER (WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL) AS broken_migrations,
       max(migration_name) AS latest_migration
FROM _prisma_migrations;
SELECT (SELECT count(*) FROM users) AS users,
       (SELECT count(*) FROM bets) AS bets,
       (SELECT count(*) FROM score_ledger) AS ledger_entries,
       (SELECT count(*) FROM processed_events) AS processed_events,
       (SELECT max(processed_at) FROM processed_events) AS last_processed_event_at;
SQL
broken="$(psql_in "$target" -tA -c \
  "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL" </dev/null)"
if [[ "$broken" != "0" ]]; then
  echo "The backup has $broken failed or unfinished migrations: the restore is not usable" >&2
  exit 1
fi

if [[ "${SKIP_RECONCILE:-0}" != "1" ]]; then
  echo "Reconciliation (dry-run) against '$target'"
  # DATABASE_URL контейнера worker указывает на рабочую базу; имя базы заменяется внутри
  # контейнера, поэтому пароль не попадает ни в аргументы, ни в вывод.
  set +e
  docker compose run --rm --no-deps -T worker sh -c \
    'DATABASE_URL="${DATABASE_URL%/*}/$1?schema=public" exec node apps/api/dist/scripts/reconcile.js' \
    reconcile "$target"
  status=$?
  set -e
  case "$status" in
    0) echo "Reconciliation: no discrepancies" ;;
    2) echo "Reconciliation found discrepancies: see the report above" >&2 ;;
    *) echo "Reconciliation did not run (exit code $status)" >&2 ;;
  esac
fi

cat <<INFO

Restored database: $target
Events processed after the backup are not in it: RabbitMQ redelivery and the inbox
(processed_events) make replaying them safe. To run the application against the copy, point
DATABASE_URL of the api and worker services to the database '$target' (users and privileges are
the same), check /health/ready of both processes and run the reconciliation again:
  docker compose exec worker node apps/api/dist/scripts/reconcile.js
Drop the copy when the drill is over:
  docker compose exec postgres sh -c 'dropdb --username="\$POSTGRES_USER" $target'
INFO
