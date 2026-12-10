-- Отпечаток содержимого события (DEC-040): повтор eventId с другим содержимым —
-- конфликт, а не дубликат. У событий, обработанных до этой миграции, отпечатка нет (NULL).
ALTER TABLE "processed_events" ADD COLUMN "payload_hash" CHAR(64);

-- SHA-256 в hex: 64 символа 0-9a-f.
ALTER TABLE "processed_events"
    ADD CONSTRAINT "chk_processed_events_payload_hash" CHECK ("payload_hash" ~ '^[0-9a-f]{64}$');
