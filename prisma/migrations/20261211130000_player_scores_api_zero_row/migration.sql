-- Роль API создаёт в player_scores только нулевую строку при регистрации (§23.16, §31.4,
-- DEC-074). Раньше у неё было право INSERT на всю таблицу, и она могла вставить строку
-- с любым счётом. Теперь право INSERT — лишь на колонку player_id: total_score берётся
-- из DEFAULT 0, updated_at — из DEFAULT CURRENT_TIMESTAMP, задать их явно API не может
-- (42501). UPDATE и DELETE у роли API не было и нет: счёт меняет только Worker.
ALTER TABLE "player_scores" ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP;

REVOKE INSERT ON TABLE "player_scores" FROM tournament_api_access;
GRANT INSERT ("player_id") ON TABLE "player_scores" TO tournament_api_access;
