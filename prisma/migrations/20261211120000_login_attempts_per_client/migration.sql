-- Блокировка входа — по паре «email + IP клиента», а не по одному email (§23.11, DEC-071):
-- неверные пароли к чужому email с другого адреса больше не закрывают вход владельцу.
--
-- Ключ строки теперь SHA-256 строки «email, перевод строки, IP». Прежние ключи (SHA-256 одного
-- email) с новыми не совпадают, поэтому прежние счётчики и блокировки сбрасываются: строки
-- живут не дольше AUTH_LOGIN_LOCKOUT_SECONDS, их удаление лишь досрочно снимает текущие
-- блокировки.
DELETE FROM "login_attempts";

ALTER TABLE "login_attempts" RENAME COLUMN "email_hash" TO "attempt_key";

ALTER TABLE "login_attempts"
    RENAME CONSTRAINT "chk_login_attempts_email_hash" TO "chk_login_attempts_attempt_key";
