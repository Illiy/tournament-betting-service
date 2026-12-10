-- Права приложения во время работы (DEC-042). Роль без входа: пользователи окружений входят
-- в неё (GRANT tournament_app_access TO ...). Миграции применяет владелец схемы, а приложение
-- работает без DDL и без UPDATE/DELETE журнала и inbox.
-- Роль общая для кластера: если её заранее создал администратор, она не пересоздаётся.
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'tournament_app_access') THEN
        CREATE ROLE tournament_app_access NOLOGIN;
    END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO tournament_app_access;

-- Состояние ставки и проекция счёта: вставка, SELECT ... FOR UPDATE и атомарные обновления.
GRANT SELECT, INSERT, UPDATE ON TABLE "bets", "player_scores" TO tournament_app_access;

-- Inbox: регистрация события и чтение отпечатка (DEC-040). Строки не меняются.
GRANT SELECT, INSERT ON TABLE "processed_events" TO tournament_app_access;

-- Журнал только дополняется (§21.5): UPDATE и DELETE запрещены правами, а не только кодом.
GRANT INSERT ON TABLE "score_ledger" TO tournament_app_access;
