#!/bin/sh
# Создаёт роль только для чтения статистики, под которой работает postgres_exporter.
# Выполняется образом postgres один раз — при инициализации пустого тома данных.
set -eu

: "${POSTGRES_EXPORTER_PASSWORD:?POSTGRES_EXPORTER_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set exporter_password="$POSTGRES_EXPORTER_PASSWORD" <<'SQL'
CREATE ROLE postgres_exporter WITH LOGIN PASSWORD :'exporter_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
GRANT pg_monitor TO postgres_exporter;
SQL
