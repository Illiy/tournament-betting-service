-- Пользователи PostgreSQL окружения Docker Compose (§31.4, DEC-042). Скрипт идемпотентен и
-- выполняется при каждом `docker compose up`, а не только при инициализации пустого тома:
-- пароли из .env применяются и к уже существующей базе.
--
-- Права задаёт миграция (роли tournament_api_access и tournament_worker_access, без LOGIN):
-- здесь создаются только пользователи для входа и выдаётся членство в этих ролях.
--   API    (tournament_api)    — пользователи, сессии, чтение рейтинга; ставки и журнал не пишет.
--   Worker (tournament_worker) — ставки, журнал очков, inbox событий; UPDATE/DELETE журнала нет.
-- Ни один из них не владеет схемой и не может выполнять DDL: миграции применяет владелец
-- (POSTGRES_USER) в сервисе migrate.
\set ON_ERROR_STOP on
\getenv api_user API_DATABASE_USER
\getenv api_password API_DATABASE_PASSWORD
\getenv worker_user WORKER_DATABASE_USER
\getenv worker_password WORKER_DATABASE_PASSWORD
\getenv exporter_password POSTGRES_EXPORTER_PASSWORD

-- Один пользователь на оба процесса получил бы права обоих и обесценил бы разделение.
SELECT :'api_user' = :'worker_user' AS same_user \gset
\if :same_user
DO $$ BEGIN RAISE EXCEPTION 'API_DATABASE_USER and WORKER_DATABASE_USER must be different users'; END $$;
\endif

-- API: вход и членство в роли API.
SELECT format('CREATE ROLE %I', :'api_user')
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = :'api_user')
\gexec
ALTER ROLE :"api_user" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
    PASSWORD :'api_password';
GRANT tournament_api_access TO :"api_user";

-- Worker: вход и членство в роли Worker.
SELECT format('CREATE ROLE %I', :'worker_user')
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = :'worker_user')
\gexec
ALTER ROLE :"worker_user" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
    PASSWORD :'worker_password';
GRANT tournament_worker_access TO :"worker_user";

-- Пользователь до v1.4 (tournament_app, общий для всех процессов): роль tournament_app_access
-- миграция v1.4 лишила всех прав, вход больше не нужен.
SELECT 'ALTER ROLE tournament_app NOLOGIN'
WHERE EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'tournament_app')
  AND 'tournament_app' NOT IN (:'api_user', :'worker_user')
\gexec

-- postgres_exporter: только чтение статистики.
SELECT 'CREATE ROLE postgres_exporter'
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'postgres_exporter')
\gexec
ALTER ROLE postgres_exporter WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
    NOBYPASSRLS PASSWORD :'exporter_password';
GRANT pg_monitor TO postgres_exporter;
