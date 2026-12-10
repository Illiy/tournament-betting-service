-- Пользователи PostgreSQL окружения Docker Compose (DEC-042). Скрипт идемпотентен и выполняется
-- при каждом `docker compose up`, а не только при инициализации пустого тома: пароль из .env
-- применяется и к уже существующей базе. Права приложения задаёт миграция (роль
-- tournament_app_access), здесь пользователь только входит в неё.
\set ON_ERROR_STOP on
\getenv app_user APP_DATABASE_USER
\getenv app_password APP_DATABASE_PASSWORD
\getenv exporter_password POSTGRES_EXPORTER_PASSWORD

-- Приложение: вход и членство в роли с правами на DML.
SELECT format('CREATE ROLE %I', :'app_user')
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = :'app_user')
\gexec
ALTER ROLE :"app_user" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
    PASSWORD :'app_password';
GRANT tournament_app_access TO :"app_user";

-- postgres_exporter: только чтение статистики.
SELECT 'CREATE ROLE postgres_exporter'
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'postgres_exporter')
\gexec
ALTER ROLE postgres_exporter WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
    NOBYPASSRLS PASSWORD :'exporter_password';
GRANT pg_monitor TO postgres_exporter;
