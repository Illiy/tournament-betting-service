# DECISIONS.md

Журнал решений Tournament Betting Service: спорные вопросы и причины выбора.
Формат записи — шаблон §15.3 технической документации (`Status`, `Context`, `Decision`,
`Alternatives`, `Consequences`) и поле `Rationale`: §15.3 требует для каждого решения
описать обоснование, а в шаблоне для него нет отдельного поля.

Здесь — почему сделано так. Что делает сервис, команды, параметры, таблицы ошибок, алертов
и переменных — в [README](README.md); запись ссылается на его раздел, а не повторяет его.

Актуальная версия требований — техническая документация v1.4. Решения, которые ей
противоречат, не удалены: у них `Status: Superseded by DEC-NNN (v1.4)`, строка «Что
изменилось» и прежний статус. Решения, которые остались в силе, но уточнены, имеют строку
«Дополнено v1.4».

Записи разделены на четыре части:

1. [Обязательные решения](#часть-1-обязательные-решения-153) — таблица §15.3.
2. [Открытые вопросы §20](#часть-2-открытые-вопросы-20) — допущения первой версии; часть из них
   v1.4 утвердила или заменила.
3. [Решения, которых нет в технической документации](#часть-3-решения-которых-нет-в-технической-документации) —
   места, где документация не давала ответа или его пришлось уточнить при реализации.
4. [Решения v1.4](#часть-4-решения-v14) — утверждённые P0 (§34), IAM, порядок событий, курсы,
   retry-топология, безопасность и эксплуатация.

## Оглавление

### Таблица §15.3

| Вопрос                                 | Решение                                                         | Запись                                                                                                           |
| -------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Как избежать повторного начисления?    | `eventId` + уникальное ограничение, отпечаток payload           | [DEC-001](#dec-001-idempotency-strategy), [DEC-048](#dec-048-event-identity-and-versions)                        |
| Где хранить историю очков?             | Append-only `score_ledger`                                      | [DEC-002](#dec-002-append-only-score-ledger)                                                                     |
| Как быстро получать рейтинг?           | Агрегированная `player_scores`                                  | [DEC-003](#dec-003-aggregated-player-scores)                                                                     |
| Как выполнять rollback?                | Компенсирующая запись `DEBIT`                                   | [DEC-004](#dec-004-rollback-as-compensating-debit)                                                               |
| Как хранить финансовые значения?       | `NUMERIC` и Decimal, scale по валюте                            | [DEC-005](#dec-005-numeric-and-decimal-arithmetic), [DEC-056](#dec-056-decimal-policy-and-currency-scale)        |
| Какой курс применять?                  | Неизменяемый snapshot, действовавший на `settledAt`             | [DEC-046](#dec-046-currency-rate-snapshots-selected-by-settledat)                                                |
| Как обрабатывать временные ошибки?     | Delayed retry 5 с / 30 с / 2 мин, затем DLQ по типу события     | [DEC-049](#dec-049-rabbitmq-topology-ordered-queue-delayed-retry-typed-dlqs)                                     |
| Как сортировать одинаковые баллы?      | Уникальная позиция, tie-break по UUID                           | [DEC-008](#dec-008-tie-break-by-player-uuid)                                                                     |
| Как обрабатывать out-of-order события? | Порядок Producer'а + `betVersion = current + 1` под блокировкой | [DEC-047](#dec-047-producer-order-guarantee-and-strict-betversion)                                               |
| Нужна ли отдельная таблица игроков?    | Да: `users` (IAM), FK из scoring-таблиц                         | [DEC-052](#dec-052-iam-inside-the-modular-monolith-identity-from-jwt)                                            |
| Нужен ли внешний сервис курсов?        | Нет: курсы из конфигурации, хранятся snapshot в БД              | [DEC-011](#dec-011-no-external-rates-service), [DEC-046](#dec-046-currency-rate-snapshots-selected-by-settledat) |

### Вопросы §20 и утверждённые решения §34

| №   | Вопрос                                                       | Решение                                                                                       | Запись                                                                           |
| --- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 1   | `winAmount` — чистая прибыль или полная выплата?             | Утверждено (P0): чистый выигрыш без ставки; `stake` не вычитается                             | [DEC-044](#dec-044-net-winamount)                                                |
| 2   | Может ли `winAmount` быть равен нулю?                        | Утверждено (P0): да, 0 очков; отрицательные отклоняются                                       | [DEC-013](#dec-013-zero-winamount-is-allowed), [DEC-044](#dec-044-net-winamount) |
| 3   | Допускаются ли дробные очки и какая точность?                | Допущение (не утверждено): да, 6 знаков                                                       | [DEC-014](#dec-014-fractional-points-with-6-decimal-places)                      |
| 4   | Какое правило округления?                                    | Допущение (не утверждено): `ROUND_HALF_UP`, один раз                                          | [DEC-015](#dec-015-round_half_up-in-one-place)                                   |
| 5   | Можно ли расширить контракт события?                         | Да: `eventId`, `eventType`, `schemaVersion`, `betVersion`, `occurredAt`; исходный формат тоже | [DEC-048](#dec-048-event-identity-and-versions)                                  |
| 6   | Rollback неизвестной ставки: delayed retry, parking или DLQ? | Delayed retry (`BET_NOT_FOUND`), затем DLQ; возврат — `dlq:redrive`                           | [DEC-047](#dec-047-producer-order-guarantee-and-strict-betversion)               |
| 7   | Гарантируется ли порядок событий одной ставки?               | Утверждено (P0): да, Producer; проверяется по `betVersion`                                    | [DEC-047](#dec-047-producer-order-guarantee-and-strict-betversion)               |
| 8   | Какой tie-break при одинаковых очках?                        | Проектный default: уникальная позиция, UUID по возрастанию                                    | [DEC-008](#dec-008-tie-break-by-player-uuid)                                     |
| 9   | Кто в рейтинге?                                              | Утверждено (P0): глобальный, все `PLAYER`, в том числе с нулём                                | [DEC-045](#dec-045-all-registered-players-are-ranked)                            |
| 10  | Заблокированные `PLAYER` в рейтинге?                         | Допущение (не утверждено): остаются, события обрабатываются                                   | [DEC-051](#dec-051-blocked-players-stay-in-processing-and-ranking)               |
| 11  | Частичный rollback, повторный settlement, корректировки?     | Не поддерживаются                                                                             | [DEC-047](#dec-047-producer-order-guarantee-and-strict-betversion)               |
| 12  | Какой курс применять?                                        | Утверждено (P0): курс на момент settlement (`settledAt`)                                      | [DEC-046](#dec-046-currency-rate-snapshots-selected-by-settledat)                |

### Заменённые решения

| Запись  | Заменена                    | Что изменилось                                               |
| ------- | --------------------------- | ------------------------------------------------------------ |
| DEC-006 | DEC-046                     | Курс по `settledAt` из snapshot, а не текущий курс обработки |
| DEC-007 | DEC-049                     | Одна очередь, три задержки retry, DLQ по типу события        |
| DEC-009 | DEC-047                     | Пропуск версии не применяется: delayed retry, затем DLQ      |
| DEC-010 | DEC-052                     | Таблица `users`, FK из scoring-таблиц                        |
| DEC-012 | DEC-044                     | `winAmount` — утверждённо net                                |
| DEC-016 | DEC-048                     | `betVersion` и `schemaVersion` вместо `eventVersion`         |
| DEC-017 | DEC-047                     | Окно ожидания — задержки `RABBITMQ_RETRY_DELAYS_MS`          |
| DEC-018 | DEC-045                     | Все `PLAYER` в рейтинге с регистрации                        |
| DEC-026 | DEC-057, DEC-052            | Формат ошибок §26.5; identity из JWT                         |
| DEC-027 | DEC-073 (частично)          | Готовность API не зависит от RabbitMQ                        |
| DEC-041 | DEC-068 (частично)          | Dry-run по умолчанию, replay с аудитом, один проход по DLQ   |
| DEC-042 | DEC-061, DEC-067 (частично) | Раздельные роли БД и пользователи RabbitMQ                   |
| DEC-053 | DEC-065 (частично)          | Access token сверяется с сессией на каждом запросе           |
| DEC-054 | DEC-066, DEC-071 (частично) | Счётчики лимитов в PostgreSQL; блокировка по «email + IP»    |
| DEC-061 | DEC-067, DEC-074 (частично) | Пользователи RabbitMQ; API вставляет только `player_id`      |
| DEC-066 | DEC-071 (частично)          | Блокировка входа по паре «email + IP клиента»                |

### Решения, которых нет в технической документации

| Запись                                                                            | Тема                                                             |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [DEC-019](#dec-019-nestjs-11-on-nodejs-22)                                        | NestJS 11 вместо 12 на Node.js 22                                |
| [DEC-020](#dec-020-amqp-client-and-reconnection)                                  | Клиент RabbitMQ и переподключение                                |
| [DEC-021](#dec-021-prisma-7-with-raw-sql-for-critical-statements)                 | Prisma 7 и SQL для критичных запросов                            |
| [DEC-022](#dec-022-whole-transaction-retry-on-deadlock-and-serialization-failure) | Повтор всей транзакции при deadlock и serialization failure      |
| [DEC-023](#dec-023-event-validation-rules)                                        | Правила валидации событий                                        |
| [DEC-024](#dec-024-business-conflicts-go-to-the-dlq)                              | Бизнес-конфликты уходят в DLQ                                    |
| [DEC-025](#dec-025-leaderboard-snapshot-and-query-plans)                          | Снимок лидерборда и планы запросов                               |
| [DEC-026](#dec-026-http-errors-and-request-id)                                    | Ошибки HTTP и request ID (заменено DEC-057)                      |
| [DEC-027](#dec-027-health-checks-and-graceful-shutdown)                           | Health checks и graceful shutdown (частично заменено DEC-073)    |
| [DEC-028](#dec-028-structured-logs-without-secrets)                               | Структурированные логи без секретов                              |
| [DEC-029](#dec-029-metrics-on-a-separate-internal-port)                           | Метрики на отдельном внутреннем порту                            |
| [DEC-030](#dec-030-monitoring-stack-and-alert-rules)                              | Стек мониторинга и правила алертов                               |
| [DEC-031](#dec-031-observability-scope-limits)                                    | Границы observability                                            |
| [DEC-032](#dec-032-docker-images-and-local-environment)                           | Docker-образы и локальное окружение                              |
| [DEC-033](#dec-033-test-infrastructure)                                           | Тестовая инфраструктура                                          |
| [DEC-034](#dec-034-producer-cli-and-seed-script)                                  | CLI Producer и seed-скрипт                                       |
| [DEC-035](#dec-035-continuous-integration)                                        | Continuous Integration                                           |
| [DEC-036](#dec-036-separate-connection-pools-and-database-timeouts)               | Раздельные пулы соединений и таймауты PostgreSQL                 |
| [DEC-037](#dec-037-consumer-pause-while-a-dependency-is-unavailable)              | Пауза consumers при недоступной базе или публикации              |
| [DEC-038](#dec-038-mandatory-publishing-and-the-canonical-retry-routing-key)      | Публикация с mandatory и канонический routing key повтора        |
| [DEC-039](#dec-039-resubscribe-after-the-broker-cancels-a-consumer)               | Повторная подписка после отмены брокером                         |
| [DEC-040](#dec-040-event-identity-content-fingerprint-and-uuid-case)              | Идентичность события: отпечаток содержимого и регистр UUID       |
| [DEC-041](#dec-041-returning-events-from-the-dlq)                                 | Возврат событий из DLQ (частично заменено DEC-068)               |
| [DEC-042](#dec-042-least-privilege-environment)                                   | Минимальные права окружения (частично заменено DEC-061, DEC-067) |
| [DEC-043](#dec-043-dependency-audit-and-overrides)                                | Аудит зависимостей и overrides                                   |

### Решения v1.4

| Запись                                                                        | Тема                                                                      |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [DEC-044](#dec-044-net-winamount)                                             | `winAmount` — чистый выигрыш (P0)                                         |
| [DEC-045](#dec-045-all-registered-players-are-ranked)                         | Все зарегистрированные `PLAYER` в рейтинге, в том числе с нулём (P0)      |
| [DEC-046](#dec-046-currency-rate-snapshots-selected-by-settledat)             | Snapshot курсов по `settledAt` (P0) (частично заменено DEC-069, 070)      |
| [DEC-047](#dec-047-producer-order-guarantee-and-strict-betversion)            | Порядок Producer'а и строгий `betVersion` (P0)                            |
| [DEC-048](#dec-048-event-identity-and-versions)                               | `eventId`, `schemaVersion`, `betVersion` (P0)                             |
| [DEC-049](#dec-049-rabbitmq-topology-ordered-queue-delayed-retry-typed-dlqs)  | Топология RabbitMQ: одна очередь, delayed retry, DLQ по типу              |
| [DEC-050](#dec-050-unknown-player-is-rejected)                                | Неизвестный игрок — `PLAYER_NOT_FOUND`                                    |
| [DEC-051](#dec-051-blocked-players-stay-in-processing-and-ranking)            | Заблокированные игроки                                                    |
| [DEC-052](#dec-052-iam-inside-the-modular-monolith-identity-from-jwt)         | IAM в монолите, identity из JWT                                           |
| [DEC-053](#dec-053-access-and-refresh-tokens)                                 | Access и refresh tokens (частично заменено DEC-065)                       |
| [DEC-054](#dec-054-passwords-login-protection-and-administrators)             | Пароли, защита входа, администраторы (частично заменено DEC-066, 071)     |
| [DEC-055](#dec-055-broker-trust-boundary-and-iam-scope)                       | Граница доверия брокера и scope IAM                                       |
| [DEC-056](#dec-056-decimal-policy-and-currency-scale)                         | Decimal-политика и scale валют                                            |
| [DEC-057](#dec-057-unified-api-error-format)                                  | Единый формат ошибок API                                                  |
| [DEC-058](#dec-058-dev-tools-and-truthful-event-lifecycle)                    | Dev-tools и правдивый жизненный цикл события                              |
| [DEC-059](#dec-059-frontends-are-not-implemented)                             | Фронтенды не реализуются                                                  |
| [DEC-060](#dec-060-pnpm-monorepo-with-separate-api-and-worker-processes)      | Монорепо pnpm, отдельные процессы API и Worker                            |
| [DEC-061](#dec-061-separate-database-roles-for-api-and-worker)                | Раздельные роли БД (частично заменено DEC-067, 074)                       |
| [DEC-062](#dec-062-reconciliation-and-score-projection-rebuild)               | Сверка и восстановление агрегата                                          |
| [DEC-063](#dec-063-migration-v14-requires-empty-scoring-tables)               | Миграция v1.4 требует пустых scoring-таблиц                               |
| [DEC-064](#dec-064-backup-and-restore-drill)                                  | Backup и проверочное восстановление                                       |
| [DEC-065](#dec-065-access-token-checked-against-its-session-on-every-request) | Мгновенный отзыв access token: проверка сессии на каждом запросе          |
| [DEC-066](#dec-066-shared-rate-limits-in-postgresql)                          | Общие rate limit в PostgreSQL и `TRUST_PROXY` (частично заменено DEC-071) |
| [DEC-067](#dec-067-separate-rabbitmq-users-for-api-worker-and-cli)            | Отдельные пользователи RabbitMQ для API, Worker и CLI                     |
| [DEC-068](#dec-068-audited-dlq-replay-limited-to-one-pass)                    | Replay из DLQ: dry-run, аудит, один проход                                |
| [DEC-069](#dec-069-rates-are-never-changed-retroactively)                     | Курс не меняется задним числом: отказ версии и проверка в сверке          |
| [DEC-070](#dec-070-currency-support-decided-by-the-snapshot-at-settledat)     | Поддержка валюты — по snapshot на `settledAt`                             |
| [DEC-071](#dec-071-login-lockout-by-email-and-client-ip)                      | Блокировка входа по паре «email + IP клиента»                             |
| [DEC-072](#dec-072-login-csrf-json-bodies-only-and-trusted-origin)            | Login CSRF: тело только JSON, `Origin` на регистрации и входе             |
| [DEC-073](#dec-073-api-readiness-does-not-depend-on-rabbitmq)                 | Готовность API не зависит от RabbitMQ                                     |
| [DEC-074](#dec-074-the-api-role-inserts-only-the-zero-score-row)              | Роль API вставляет в `player_scores` только `player_id`                   |
| [DEC-075](#dec-075-runtime-image-keeps-only-packages-reachable-from-the-apps) | В runtime-образе только пакеты, достижимые из приложений                  |
| [DEC-076](#dec-076-explicit-test-mode-for-the-original-leaderboard-call)      | Явный тестовый режим исходного вызова рейтинга                            |

---

## Часть 1. Обязательные решения (§15.3)

## DEC-001: Idempotency strategy

Status: Accepted; дополнено 10.12.2026 — повтор `eventId` с другим содержимым считается
конфликтом, а не дубликатом (DEC-040)
Дополнено v1.4 (DEC-048): inbox хранит также `bet_id`, `bet_version`, `schema_version`; `payload_hash` обязателен.

Context:
RabbitMQ доставляет сообщения at-least-once: одно сообщение может прийти повторно —
после сбоя между COMMIT в PostgreSQL и ACK, после переподключения, после retry.
COMMIT и ACK не образуют общей транзакции (§8.3, §21.1).

Decision:
Каждое событие несёт `eventId` (UUID; в исходном формате задания — свойство AMQP
`messageId`, DEC-016). Первая операция бизнес-транзакции — регистрация события в inbox
`processed_events`:

```sql
INSERT INTO processed_events (event_id, event_type, payload_hash) VALUES ($1, $2, $3)
ON CONFLICT (event_id) DO NOTHING
RETURNING event_id;
```

Строка вернулась — транзакция применяет бизнес-эффект. Не вернулась — событие уже
обработано: транзакция фиксируется без изменений, сообщение подтверждается (ACK), растёт
`bet_events_duplicate_total`. Если `eventId` зарегистрирован с другим типом или другим
отпечатком содержимого (`payload_hash`), это не дубликат, а повторно использованный
идентификатор: `EVENT_ID_CONFLICT`, DLQ (DEC-040). Регистрация и все бизнес-изменения
выполняются в одной транзакции через один transaction client (`TransactionRunner.run`).
Вторая линия защиты — `UNIQUE (score_ledger.event_id)` и `UNIQUE (score_ledger.bet_id, type)`.

Alternatives:

- Проверять только состояние ставки: не отличает повтор того же события от другого
  события той же ставки.
- Отдельный Redis lock: ещё одна система, блокировка не атомарна с COMMIT PostgreSQL.
- Регистрировать `eventId` отдельной транзакцией: сбой между транзакциями пометит событие
  обработанным без бизнес-эффекта.
- Считать идентификатором события только AMQP `messageId`: значение зависит от транспорта.
  В расширенном контракте идентификатор — часть события; `messageId` используется только
  для исходного формата задания, где другого идентификатора нет (DEC-016).

Rationale:
Гарантию даёт уникальный индекс PostgreSQL, а не порядок операций в коде. Конкурирующие
вставки одного `eventId` сериализуются индексом: если первая транзакция откатится, вторая
зарегистрирует событие; если первая зафиксируется, вторая увидит конфликт.

Consequences:
At-least-once доставка даёт effectively-once бизнес-эффект для каждого `eventId`.
`processed_events` растёт на строку за событие. Удалить строку inbox, на которую ссылается
запись журнала, не даёт внешний ключ `ON DELETE RESTRICT`: очистка возможна только вместе
с журналом (варианты — в Known Limitations README).
Проверено integration-тестами: 8 параллельных доставок одного события дают 1 обработку и
7 дубликатов; повтор после COMMIT не меняет баланс; ошибка после регистрации откатывает
и регистрацию (§21.11, п. 1, 4, 8).

## DEC-002: Append-only score ledger

Status: Accepted

Context:
Нужна аудируемая история начислений и списаний (§2.5). Отмена ставки не должна стирать
исходное начисление.

Decision:
Таблица `score_ledger`: `event_id` (UNIQUE), `bet_id`, `player_id`, `type` (`CREDIT` или
`DEBIT`), `amount NUMERIC(20,6) >= 0`, `created_at`. Записи только добавляются: в коде нет
`UPDATE` и `DELETE` этой таблицы, внешние ключи на `bets` и `processed_events` объявлены
`ON DELETE RESTRICT ON UPDATE RESTRICT`. Направление задаёт `type`, сумма всегда
положительна. `UNIQUE (bet_id, type)` — не больше одного начисления и одного списания на ставку.

Alternatives:

- Хранить только текущий баланс: нет истории, начисления нельзя проверить.
- Знаковая сумма (минус для списаний): теряется явная семантика операции; §21.5 исходит
  из положительной суммы.
- Считать баланс из журнала при каждом запросе: дорого для лидерборда (см. DEC-003).
- Запретить изменение журнала триггером или правами: возможно, но для текущего объёма
  достаточно отсутствия таких запросов в коде и ограничений FK.

Rationale:
Журнал — источник истины для аудита; агрегат `player_scores` — его проекция, обновляемая
в той же транзакции.

Consequences:
Для каждого игрока `SUM(CREDIT) − SUM(DEBIT) = player_scores.total_score`; integration-тесты
атомарности проверяют это равенство после каждого сценария. `UNIQUE (bet_id, type)` не
допускает частичных корректировок: если они появятся, модель нужно расширить (§21.6).

## DEC-003: Aggregated player scores

Status: Accepted
Дополнено v1.4 (DEC-045): строка `player_scores` создаётся при регистрации игрока, а не первым начислением.

Context:
Лидерборд отдаёт топ-100 и позицию игрока; суммировать журнал на каждый запрос нельзя (§10.6).

Decision:
Денормализованная таблица `player_scores (player_id PK, total_score NUMERIC(20,6) >= 0,
updated_at)` с индексом `idx_player_scores_leaderboard (total_score DESC, player_id ASC)`.
Обновляется атомарным SQL в транзакции события (§21.5):

- `CREDIT` — upsert `INSERT … ON CONFLICT (player_id) DO UPDATE SET total_score =
player_scores.total_score + EXCLUDED.total_score`;
- `DEBIT` — `UPDATE … SET total_score = total_score − $amount WHERE player_id = $player AND
total_score >= $amount RETURNING player_id`. Если строка не вернулась — нарушен
  инвариант баланса: `SCORE_INVARIANT_VIOLATION`, транзакция откатывается целиком.

Alternatives:

- `SUM` по `score_ledger` в каждом запросе — O(размер журнала).
- Materialized view — устаревает между `REFRESH`.
- Redis sorted set — вторая система хранения и проблема согласованности (§17).
- `SELECT`, вычисление в Node.js и `UPDATE` — lost update при параллельных начислениях.

Rationale:
Атомарный SQL исключает lost update без отдельной блокировки строки игрока; проекция
меняется в той же транзакции, что и журнал, поэтому всегда с ним согласована.

Consequences:
Топ-100 читается по индексу (DEC-025). Строка активного игрока — точка конкуренции:
она заблокирована до конца транзакции, параллельные начисления ему выполняются по очереди.
Проверено: 20 параллельных начислений одному игроку дают точную сумму (§21.11, п. 7).

## DEC-004: Rollback as compensating DEBIT

Status: Accepted
Дополнено v1.4 (DEC-047): rollback применяется только как следующая версия ставки (`betVersion = current + 1`).

Context:
`bet.rollback` отменяет очки, начисленные за ставку (§1, §3.2), а журнал неизменяем (DEC-002).

Decision:
Одна транзакция (§9.2, §21.4): регистрация `eventId` → `SELECT … FOR UPDATE` строки
ставки → проверки (ставка есть, `playerId` совпадает, `eventVersion` новее применённой,
статус `SETTLED`) → `DEBIT` на сохранённое `bets.score_awarded` → атомарное уменьшение
`player_scores` → статус `ROLLED_BACK` и `event_version` события. Запись `CREDIT` не
изменяется и не удаляется. Сумма не пересчитывается по текущему курсу.

Alternatives:

- Удалить или пометить `CREDIT`: теряется история.
- Пересчитать сумму по текущему курсу: компенсация разойдётся с начислением (§7.4).
- Отрицательная запись `CREDIT`: смешивает типы операций.

Rationale:
Компенсирующая запись сохраняет историю, а списание ровно начисленной суммы сохраняет
инвариант `total_score >= 0`.

Consequences:
Повторный rollback с тем же `eventId` — дубликат; с новым `eventId` — конфликт состояния
без повторного списания (DEC-024). Rollback после изменения курса списывает исходные
очки: проверено integration-тестом и E2E-тестом с перезапуском приложения на новом курсе.

## DEC-005: NUMERIC and Decimal arithmetic

Status: Accepted
Дополнено v1.4 (DEC-056): входная сумма дополнительно проверяется по scale валюты (`CURRENCY_SCALES`).

Context:
JavaScript `number` не представляет десятичные дроби точно (§2.4). Суммы в BTC имеют
8 знаков, курсы — до 10.

Decision:

- PostgreSQL: `stake`, `win_amount` — `NUMERIC(20,8)`; `exchange_rate_usd` — `NUMERIC(20,10)`;
  `score_awarded`, `amount`, `total_score` — `NUMERIC(20,6)`.
- Код: decimal.js через клон `PreciseDecimal` (`precision: 64`, `ROUND_HALF_UP`).
  Произведение `NUMERIC(20,8) × NUMERIC(20,10)` содержит до 40 значащих цифр; стандартные
  20 цифр decimal.js округлили бы промежуточный результат, и итог зависел бы от двойного
  округления.
- Значения передаются строками на всех границах: в событиях (JSON-число отклоняется
  валидацией), в параметрах SQL (`::numeric`), из SQL (`::text`), в ответе API.
- `number` используется только для значений метрик Prometheus (их модель — float64):
  это наблюдаемость, а не бизнес-данные.

Alternatives:

- `Prisma.Decimal`: тот же decimal.js, но со стандартной точностью 20 цифр.
- Целые минимальные единицы (`bigint`): у валют разная точность, у очков своя — 6 знаков.
- `number`/float: неточен.

Rationale:
Точная арифметика и единственное явное округление (DEC-015).

Consequences:
Запрет `number` для денег и очков закреплён в AGENTS.md. Граничные значения покрыты
unit-тестами: максимальные суммы, округление, переполнение (`SCORE_OUT_OF_RANGE`, DEC-014).

## DEC-006: Exchange rate from configuration

Status: Superseded by DEC-046 (v1.4)
Что изменилось: курс выбирается из неизменяемого snapshot, действовавшего на `settledAt`, а не из текущей конфигурации на момент обработки.
Ранее: Accepted

Context:
Суммы конвертируются в USD по курсам из конфигурации (§7.2); rollback должен компенсировать
фактическое начисление (§7.4).

Decision:
`CURRENCY_RATES_USD=USD:1,EUR:1.08,THB:0.031,BTC:95000` — сколько USD стоит единица валюты.
Строка проверяется при старте (Joi → `parseCurrencyRates`): формат `CODE:RATE`, код — три
заглавные буквы без повторов, курс — положительная десятичная строка, помещающаяся
в `NUMERIC(20,10)`, курс USD обязателен и равен 1. С некорректной конфигурацией приложение
не стартует. Неизвестная валюта события → `UNSUPPORTED_CURRENCY` → DLQ, курс по умолчанию
не подставляется. Применённый курс и начисленные очки сохраняются в `bets` при settlement.

Alternatives:

- Внешний сервис курсов (DEC-011).
- Курс в событии: в контракте его нет.
- Таблица курсов в БД с историей: не требуется заданием.

Rationale:
Детерминированный расчёт без внешних зависимостей; сохранённый курс делает начисление
воспроизводимым и проверяемым.

Consequences:
Применяется курс, действующий в момент обработки события сервисом, а не в момент
`settledAt`: истории курсов нет. Курсы читаются при старте, их изменение требует
перезапуска. Проверено E2E: приложение с `EUR:1.08` начисляет 108 очков, приложение
с `EUR:2` откатывает ту же ставку списанием 108.

## DEC-007: Limited retry and DLQ

Status: Superseded by DEC-049 (v1.4)
Что изменилось: одна очередь `bet.events.queue`, задержки `RABBITMQ_RETRY_DELAYS_MS` (5 с, 30 с, 2 мин) через `bet.retry`, DLQ по типу события через `bet.dlx`; `RABBITMQ_MAX_RETRIES` и `RABBITMQ_RETRY_DELAY_MS` удалены.
Ранее: Accepted; пересмотрено 10.12.2026 — недоступность PostgreSQL и сбой публикации копии больше не расходуют попытки (DEC-037), копия публикуется с routing key типа события (DEC-038), события из DLQ возвращаются командой (DEC-041)

Context:
Временные ошибки нужно повторять ограниченно, постоянные — не повторять, без горячего
цикла `nack(requeue=true)` (§8.4, §21.10). Delayed-message plugin нельзя предполагать (§8.1).

Decision:
Задержанный повтор через TTL + DLX:

```text
bet.events (topic) ── bet.settled ─▶ bet.settled.queue ─┐
                   └─ bet.rollback ─▶ bet.rollback.queue ┤ consumer
                                                          │
  временная ошибка: копия в bet.events.retry (direct) ─▶ bet.<type>.retry.queue
      (per-message TTL = RABBITMQ_RETRY_DELAY_MS, без consumers)
      ─ по истечении TTL ─▶ bet.events ─▶ исходная очередь
  постоянная ошибка, конфликт или исчерпанные попытки:
      nack(requeue=false) ─▶ bet.events.dlx (fanout) ─▶ bet.events.dlq
```

Consumer публикует копию в retry exchange с routing key типа события и заголовками
`x-retry-attempt` и `x-last-error-code`, ждёт publisher confirm и только после этого
подтверждает оригинал. Номер попытки берётся из `x-retry-attempt`, только если сообщение
вернулось из retry-очереди своего типа — в `x-death` есть запись этой очереди с причиной
`expired`. Заголовок от продюсера не учитывается: иначе `x-retry-attempt: 5` отправил бы
событие в DLQ при первой же временной ошибке (такой заголовок попадает в лог `warn`). Если копию опубликовать не удалось, consumers встают на паузу до
восстановления публикации, а оригинал возвращается в очередь — сообщение не теряется
(DEC-037). Попыток не больше `RABBITMQ_MAX_RETRIES` (по умолчанию 5 с задержкой 10 с).

Категории ошибок:

| Категория       | Коды                                                                                                                                                                        | Действие                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Временная       | `BET_NOT_FOUND`, `DATABASE_TIMEOUT`, `DATABASE_TRANSACTION_FAILED`, `UNEXPECTED_ERROR`                                                                                      | retry, затем DLQ                                                   |
| Зависимость     | `DATABASE_UNAVAILABLE`                                                                                                                                                      | пауза consumers, сообщение в очередь без расхода попытки (DEC-037) |
| Постоянная      | `MALFORMED_MESSAGE`, `VALIDATION_FAILED`, `EVENT_TYPE_MISMATCH`, `UNSUPPORTED_CURRENCY`, `SCORE_OUT_OF_RANGE`, `SCORE_INVARIANT_VIOLATION`, `DATABASE_CONSTRAINT_VIOLATION` | сразу DLQ                                                          |
| Бизнес-конфликт | `INVALID_STATE_TRANSITION`, `PLAYER_MISMATCH`, `STALE_EVENT_VERSION`, `EVENT_ID_CONFLICT`                                                                                   | запись в лог, DLQ                                                  |
| Дубликат        | —                                                                                                                                                                           | ACK без эффекта                                                    |

Alternatives:

- `nack(requeue=true)`: горячий цикл.
- Delayed-message plugin: не входит в стандартную поставку RabbitMQ.
- `delivery-limit` quorum-очередей: ограничивает число доставок, но не даёт задержки.
- Повтор внутри процесса (`sleep`): занимает слот prefetch и теряется при рестарте.
- Экспоненциальная задержка в одной retry-очереди: per-message TTL в classic-очереди
  истекает только у головы очереди, и короткая задержка ждала бы длинную.

Rationale:
Стандартные механизмы RabbitMQ; задержка переживает рестарт приложения; номер попытки
явно виден в заголовке. Одинаковая задержка сохраняет порядок истечения FIFO.

Consequences:
Сообщение, прошедшее повторы, приходит в DLQ с `x-retry-attempt` и `x-last-error-code`;
отклонённое с первой попытки (постоянная ошибка, конфликт) — только с `x-death` от брокера.
Причина видна в логе (`errorCode`, `reason`) и в метриках (`bet_event_dlq_total{error_code}`),
а алерт `DLQMessagesDetected` сообщает о новых сообщениях. `UNEXPECTED_ERROR`
считается временной: неизвестная ошибка, например сетевой сбой драйвера, не должна
отправлять событие в DLQ с первой попытки, а число повторов всё равно ограничено.
Первая версия считала временной и недоступность PostgreSQL: отказ базы дольше
`RABBITMQ_MAX_RETRIES × RABBITMQ_RETRY_DELAY_MS` (около 50 с) отправлял в DLQ все события,
пришедшие за это время. Теперь это пауза consumers (DEC-037).

## DEC-008: Tie-break by player UUID

Status: Accepted
Дополнено v1.4 (DEC-045): tie-break `player_id ASC` подтверждён как проектный default §30.2 и §34.

Context:
Порядок при одинаковых очках не задан (§10.4, вопрос 9 §20).

Decision:
`ORDER BY total_score DESC, player_id ASC`. Тип `uuid` сравнивается побайтно, что совпадает
с лексикографическим порядком канонической записи в нижнем регистре. Ранг уникален:
в топе — индекс + 1, для текущего игрока — число игроков выше по тому же порядку + 1.

Alternatives:

- `RANK()` / `DENSE_RANK()` — одинаковые места при равных очках (спортивное ранжирование).
- Раньше набравший счёт выше: нужно хранить момент достижения счёта, который меняется при
  каждом начислении и откате.

Rationale:
Детерминированный и уникальный порядок, который поддерживает индекс
`idx_player_scores_leaderboard`.

Consequences:
У игроков с равными очками разные места, и порядок между ними не несёт бизнес-смысла.
Смена правила затрагивает два SQL-запроса. Проверено integration- и E2E-тестами.

## DEC-009: Out-of-order events

Status: Superseded by DEC-047 (v1.4)
Что изменилось: Producer гарантирует порядок; применяется только `betVersion = current + 1` под блокировкой, пропуск версии не применяется (delayed retry, затем DLQ), а не пишет предупреждение.
Ранее: Accepted

Context:
RabbitMQ не гарантирует порядок при нескольких consumers, повторных доставках и retry
(§8.5). Порядок событий одной ставки не гарантирован (вопрос 7 §20 — принятое допущение).

Decision:
Контракт содержит `eventVersion` — версию события в рамках ставки. `bets.event_version`
хранит версию последнего применённого события. Допустимые переходы:

```text
(нет ставки) ──bet.settled──▶ PENDING ─(та же транзакция)─▶ SETTLED ──bet.rollback──▶ ROLLED_BACK
```

- Событие с версией не новее применённой — `STALE_EVENT_VERSION`, в DLQ.
- Пропуск версий (settlement v1 → rollback v3) не блокирует переход: в лог пишется
  предупреждение `Event version gap detected` с числом пропущенных версий.
- Rollback раньше settlement — ограниченный retry (DEC-017).
- Маршрутизация по `betId` в отдельные очереди (§8.5, «при необходимости») не используется:
  корректность обеспечивают версии и правила переходов, а не порядок доставки.

Alternatives:

- Consistent hash exchange по `betId` и single active consumer: сохраняет порядок только
  внутри очереди, усложняет масштабирование и не защищает от retry.
- Таблица ожидающих событий: см. DEC-017.
- Только статусы без версий: устаревшее событие нельзя отличить от нового.

Rationale:
Версия и конечный автомат состояний детерминированно отбрасывают устаревшие события.

Consequences:
Защита рассчитана на последовательность settlement → rollback. Settlement, пришедший после
rollback той же ставки, — конфликт (`STALE_EVENT_VERSION`), в DLQ. Если producer присвоит
событиям одной ставки немонотонные версии, сервис применит первое допустимое событие.

## DEC-010: No players table

Status: Superseded by DEC-052 (v1.4)
Что изменилось: появилась таблица `users`; `playerId` ставок, журнала и очков — FK на `users.id`.
Ранее: Accepted

Context:
Кроме `playerId`, контракт не содержит данных игрока.

Decision:
Отдельной таблицы игроков нет. Игрок участвует в рейтинге, когда у него есть строка
`player_scores`: её создаёт первый settlement.

Alternatives:

- Таблица `players` с внешними ключами: данных для неё нет, пришлось бы создавать пустые
  строки, а сама таблица дублировала бы `player_scores`.

Rationale:
Таблица не нужна текущему контракту — так и сформулировано решение в таблице обязательных
решений §15.3 («Нужна ли отдельная таблица игроков?»).

Consequences:
API не различает «такого игрока нет» и «у игрока ещё не было ни одного settlement»: в обоих
случаях `currentPlayer: null`. Игрок с нулём после отмены ставки сохраняет строку и позицию
(DEC-018). Существование `player_id` не проверяется. Профиль игрока, если он понадобится,
добавляется миграцией.

## DEC-011: No external rates service

Status: Accepted
Дополнено v1.4 (DEC-046): курсы из конфигурации регистрируются неизменяемыми snapshot в БД; внешнего сервиса по-прежнему нет.

Context:
Курсы задаются конфигурацией (§1, §7.2); внешний сервис курсов — в списке того, что не
нужно добавлять без необходимости (§17).

Decision:
Курсы — только из `CURRENCY_RATES_USD` (DEC-006).

Alternatives:

- HTTP-сервис курсов с кэшем.
- Таблица курсов, обновляемая по расписанию.

Rationale:
Внешняя зависимость добавила бы точку отказа и вопрос, курс на какой момент применять.

Consequences:
Изменение курсов требует перезапуска. Исторические курсы хранятся только как применённый
курс каждой ставки.

---

## Часть 2. Открытые вопросы §20

## DEC-012: winAmount is used as reported

Status: Superseded by DEC-044 (v1.4)
Что изменилось: `winAmount` утверждён как чистый выигрыш без возвращённой ставки (net); формула прежняя, `stake` не вычитается.
Ранее: Accepted (допущение по вопросу 1 §20)

Context:
Задание: «1 очко за каждый 1 USD выигрыша». Не уточнено, что такое `winAmount`: чистая
прибыль или полная выплата, включающая ставку.

Decision:
`winAmount` используется так, как его передал источник событий: очки = `winAmount` × курс
(§7.1). `stake` в расчёте не участвует и сохраняется в `bets` для аудита.

Alternatives:

- `winAmount − stake` (чистая прибыль): при проигрыше значение отрицательное, нужно
  отдельное правило для таких ставок.
- `max(0, winAmount − stake)`.

Rationale:
Признака «gross/net» в контракте нет; определять прибыль — правило системы-источника,
а формула §7.1 использует `winAmount` напрямую.

Consequences:
Если ожидается чистая прибыль, меняется одна формула в `ScoringService.calculate` и тесты.
Данные ставок (`stake`, `win_amount`, курс) сохранены, поэтому исторические очки можно
пересчитать.

## DEC-013: Zero winAmount is allowed

Status: Accepted (допущение по вопросу 2 §20)
Дополнено v1.4 (DEC-044): ноль утверждён P0 §34 («проигрыш — 0 очков»); строка `player_scores` существует с регистрации (DEC-045).

Context:
Проигранная ставка может иметь нулевой выигрыш. Отрицательные значения нужно отклонять (§5.3).

Decision:
`winAmount >= 0`: ноль допустим — ставка рассчитывается, начисляется 0 очков, создаются
`CREDIT` на 0 и строка `player_scores`. Отрицательное значение, знак, экспонента,
JSON-число вместо строки — `VALIDATION_FAILED`, в DLQ. `stake` должен быть строго больше нуля.

Alternatives:

- Отклонять ноль: событие о проигрыше считалось бы ошибкой, а ставку нельзя было бы
  корректно отменить.
- Не создавать запись журнала для нуля: у части рассчитанных ставок не было бы `CREDIT`,
  и rollback пришлось бы обрабатывать отдельно.

Rationale:
Одна модель для всех ставок: у каждой рассчитанной ставки есть `CREDIT`, у отменённой —
`DEBIT` той же суммы.

Consequences:
Игрок, у которого только проигранные ставки, есть в рейтинге с 0.000000 (DEC-018);
в журнале есть записи `CREDIT` на 0.

## DEC-014: Fractional points with 6 decimal places

Status: Accepted (допущение по вопросу 3 §20)
Дополнено v1.4 (DEC-056): точность очков всё ещё не подтверждена (§34) — допущение сохраняется.

Context:
Конвертация даёт дробные значения: 0.01 BTC × 95000 = 950 USD, 1 THB × 0.031 = 0.031 USD.

Decision:
Очки дробные, 6 знаков после точки (`NUMERIC(20,6)`, до 14 цифр целой части). В API очки —
строки с 6 знаками (`"108.000000"`). Если рассчитанные очки не помещаются в `NUMERIC(20,6)`
(≥ 10^14), событие отклоняется до записи в БД как `SCORE_OUT_OF_RANGE` (постоянная ошибка, DLQ).
Итоговый счёт игрока ограничен той же границей: CREDIT проверяет её в том же UPSERT, что и
начисляет (как DEBIT проверяет баланс), и при выходе за границу транзакция откатывается
целиком с `SCORE_OUT_OF_RANGE` — вместо ошибки PostgreSQL 22003 `numeric field overflow`.

Alternatives:

- Целые очки: малые выигрыши в BTC и THB теряли бы точность.
- Больше знаков: не нужно для бизнес-смысла «1 очко за 1 USD».

Rationale:
§7.3 рекомендует 6 знаков. Наименьший выигрыш в BTC (0.00000001 × 95000 = 0.00095 USD)
представим.

Consequences:
Переполнение не доходит до PostgreSQL в виде ошибки драйвера. Граница очков ставки проверена
unit-тестами: 1052631578.94736842 BTC даёт 99999999999999.999900 очков, на одну единицу
последнего знака больше — `SCORE_OUT_OF_RANGE`. Граница итога — integration-тестом:
итог 99999999999999.999999 принимается, следующее начисление 0.000001 откатывает
транзакцию без ставки, записи журнала и регистрации события.

## DEC-015: ROUND_HALF_UP in one place

Status: Accepted (допущение по вопросу 4 §20)
Дополнено v1.4 (DEC-056): правило округления всё ещё не подтверждено (§34) — допущение сохраняется.

Context:
Правило округления в задании не определено (§7.3).

Decision:
`ROUND_HALF_UP` до 6 знаков выполняется один раз — в `ScoringService.calculate`, после
точного умножения с точностью 64 цифры (DEC-005). Конвертер, репозитории и SQL не округляют.

Alternatives:

- `ROUND_HALF_EVEN` (банковское): меньше систематическое смещение на больших объёмах.
- `ROUND_DOWN`: никогда не начисляет больше заработанного.

Rationale:
§7.3 предлагает `ROUND_HALF_UP`, правило понятно бизнесу.

Consequences:
0.00000250 USD → 0.000003; 0.00011250 EUR × 1.08 = 0.0001215 → 0.000122 (вычисление
в `number` дало бы 0.000121). Оба случая зафиксированы unit-тестами. Смена правила —
одна константа `ScoringService.ROUNDING`.

## DEC-016: Extended event contract

Status: Superseded by DEC-048 (v1.4)
Что изменилось: `eventVersion` заменён на `betVersion` и отдельный `schemaVersion`; в исходном формате `betVersion` берётся из AMQP-заголовка `x-bet-version`, а не выводится по типу события.
Ранее: Accepted (допущение по вопросу 5 §20); пересмотрено 10.12.2026 — принимается и исходный формат задания

Context:
Исходный формат `bet.settled` не содержит идентификатора события, а `betId` им считать
нельзя: у одной ставки несколько событий (§5.1). Первая версия сервиса принимала только
расширенный контракт: событие в формате из текста задания уходило в DLQ, то есть сервис
не обрабатывал события, которые описывает само задание.

Decision:
Принимаются оба формата: расширенный контракт §5.1–5.2 и исходный формат задания — payload
без `eventId`, `eventType`, `eventVersion` и `occurredAt`, которые берутся из сообщения AMQP:
`eventId` — из свойства `messageId`, `eventType` — по очереди, версия — по месту события
в жизненном цикле ставки, время — из свойства `timestamp` или момента получения. Поля,
их правила и источники — README, раздел 5.

Формат определяется по payload: есть хотя бы одно из четырёх полей — расширенный, и тогда
обязательны все четыре. Значения по умолчанию в расширенный формат не подставляются:
частично заполненный конверт — ошибка источника, а не исходный формат.

`bet.rollback` берёт из payload только `betId` и `playerId` (и поля конверта): остальные
поля не перезаписывают данные рассчитанной ставки. Producer публикует оба формата
(`--format original`, DEC-034).

Alternatives:

- Только расширенный контракт (первая версия): события в формате задания не обрабатывались.
- `betId` как `eventId` исходного формата: settlement и rollback одной ставки стали бы одним
  событием.
- `eventId` как хеш payload: два разных события с одинаковым содержимым слились бы в одно.
- Подставлять недостающие поля и в расширенном формате: опечатка в имени поля молча
  превращала бы событие в событие другой версии.

Rationale:
Идемпотентность (DEC-001) требует идентификатора события, не зависящего от содержимого;
`messageId` — штатное свойство AMQP, которое задаёт producer. Версии по месту в жизненном
цикле совпадают с версиями, которые Producer ставит по умолчанию в расширенном формате,
поэтому события одной ставки в разных форматах согласованы (DEC-009).

Consequences:

- Событие исходного формата без `messageId` или с `messageId` не в формате UUID уходит
  в DLQ как `VALIDATION_FAILED` (`violations: ["messageId:isUuid"]`).
- Идемпотентность исходного формата зависит от producer'а: при повторной отправке он должен
  ставить тот же `messageId`.
- Версию выше 2 (например, повторный расчёт после отмены) исходный формат выразить не может:
  для этого нужен расширенный.
- Формат виден в логе обработки (поле `contract`: `extended` или `original`).

## DEC-017: Rollback before settlement

Status: Superseded by DEC-047 (v1.4)
Что изменилось: механизм прежний (`BET_NOT_FOUND`, delayed retry), но окно — задержки `RABBITMQ_RETRY_DELAYS_MS` (5 с + 30 с + 2 мин), затем DLQ `bet.rollback.dlq`.
Ранее: Accepted (допущения по вопросам 6 и 8 §20)

Context:
Rollback может прийти раньше settlement: события доставляются независимо, settlement может
уйти на retry. Отмену нельзя подтвердить и потерять (§9.4, §21.4).

Decision:
Ограниченный retry. Rollback без ставки — `BET_NOT_FOUND`, временная ошибка: транзакция
откатывается целиком (включая регистрацию `eventId`, поэтому повтор не считается
дубликатом), копия уходит в retry-очередь с задержкой `RABBITMQ_RETRY_DELAY_MS`, не больше
`RABBITMQ_MAX_RETRIES` раз (по умолчанию 5 × 10 с). Появилась ставка — rollback
применяется. Не появилась — сообщение уходит в DLQ (`reason: retries_exhausted`,
`x-last-error-code: BET_NOT_FOUND`) и срабатывает алерт `DLQMessagesDetected`. Ожидание
settlement пишется в лог уровнем `warn`, а не `error`, и не участвует в алерте
`EventProcessingErrorsHigh`.

Alternatives:

- Parking: таблица ожидающих rollback, которые применяются при появлении settlement. Даёт
  гарантию при любом порядке, но добавляет состояние «ожидает» и проверку ожидающих отмен
  в settlement.
- Сразу в DLQ: штатная гонка settlement и rollback требовала бы ручного разбора.
- ACK без эффекта: отмена потерялась бы (запрещено §9.4).

Rationale:
§9.4 допускает retry/parking queue для тестового задания; retry использует уже
существующую топологию (DEC-007).

Consequences:
Окно ожидания ограничено (~50 с по умолчанию). Если settlement задерживается дольше, отмена
окажется в DLQ: после появления ставки её возвращает команда
`npm run dlq:redrive -- --error-code BET_NOT_FOUND` (DEC-041).
Проверено E2E: rollback неизвестной ставки ждёт settlement и применяется; если ставка так
и не появилась, сообщение в DLQ с `x-retry-attempt` = максимуму попыток и кодом `BET_NOT_FOUND`.

## DEC-018: Players with zero score stay ranked

Status: Superseded by DEC-045 (v1.4)
Что изменилось: в рейтинге каждый зарегистрированный `PLAYER` с момента регистрации: строка `player_scores` создаётся вместе с пользователем, а не первым settlement.
Ранее: Accepted (допущение по вопросу 10 §20)

Context:
После отмены единственной ставки или после проигрышной ставки `total_score = 0`.

Decision:
Игрок участвует в рейтинге, пока у него есть строка `player_scores`, в том числе с нулём:
он может попасть в топ (ниже всех положительных счетов) и получает позицию. При обнулении
строка не удаляется. `currentPlayer: null` — только если строки нет (у игрока не было
ни одного settlement).

Alternatives:

- Исключать нулевые счета (`WHERE total_score > 0`) из топа и позиции.
- Удалять строку при обнулении: гонка с параллельным начислением.

Rationale:
Позиция определена для каждого участника турнира; запросы проще и используют индекс.

Consequences:
В рейтинге бывают игроки с 0.000000; между собой они упорядочены по UUID. Сменить правило —
добавить условие в три запроса. Проверено integration-тестом: после отката игрок остаётся
в рейтинге с нулём и получает позицию.

---

## Часть 3. Решения, которых нет в технической документации

## DEC-019: NestJS 11 on Node.js 22

Status: Accepted
Дополнено v1.4 (DEC-060): версии закреплены в `package.json` и `pnpm-lock.yaml` (pnpm).

Context:
Стек §11: Node.js 22 LTS, NestJS, Jest и Supertest. На момент реализации последняя версия
`@nestjs/core` в npm — 12.6.3 (тег `latest`), линия 11 — 11.2.12 (тег `legacy`). NestJS 12
публикуется только как ES-модули. Jest на Node.js 22 не загружает ES-модули через
`require()`: нативная поддержка `require(esm)` в Jest требует Node.js 24.9+.

Decision:
NestJS 11.2.12; все пакеты `@nestjs/*` из одной линии; приложение собирается в CommonJS.
Все зависимости закреплены точными версиями в `package.json` и `package-lock.json`,
`engines.node` — `>=22.12 <23`.

Alternatives:

- NestJS 12 с переводом приложения на ESM и Jest с `--experimental-vm-modules`:
  экспериментальный режим, перестройка сборки, тестов и сгенерированного Prisma-клиента.
- Node.js 24: противоречит §11.
- Другой test runner: противоречит §11.

Rationale:
Стек §11 без экспериментальных флагов. API NestJS, нужный этому сервису, в линиях 11 и 12
одинаков.

Consequences:
Переход на NestJS 12 возможен вместе с переходом на Node.js 24 или на ESM; код модулей при
этом не меняется.

## DEC-020: AMQP client and reconnection

Status: Accepted

Context:
§8.2: durable-топология, persistent-сообщения, publisher confirms, manual ACK, ограниченный
prefetch, корректное закрытие. Соединение должно восстанавливаться после рестарта брокера
без рестарта приложения.

Decision:
amqplib 2.4.3 и amqp-connection-manager 5.0.1: переподключение каждые 2 с, heartbeat 15 с.
На каждом (пере)подключении заново объявляется топология (операции идемпотентны)
и восстанавливаются подписки. У каждого consumer'а свой канал, prefetch =
`RABBITMQ_PREFETCH`; публикация идёт через confirm-канал и ждёт подтверждения брокера.
Ошибки соединения, каналов, публикации и ACK считаются в `rabbitmq_errors_total{kind}`.

amqp-connection-manager 5.0.1 в CommonJS-сборке подключает ESM-пакет promise-breaker 7.
В Node.js 22.12+ это работает через встроенный `require(esm)` (отсюда нижняя граница
`engines.node`), а Jest на Node.js 22 так не умеет: конфигурации Jest компилируют
promise-breaker в CommonJS через ts-jest (`transform` и `transformIgnorePatterns`).

Alternatives:

- Только amqplib с собственным переподключением: больше кода в критичном месте.
- `@nestjs/microservices` (RMQ transport): собственный формат сообщений, ограниченное
  управление топологией retry и DLX.
- `@golevelup/nestjs-rabbitmq`: retry и DLQ всё равно пришлось бы строить самим.

Rationale:
Проверенная библиотека переподключения поверх официального клиента и полный контроль над
топологией и подтверждениями.

Consequences:
Пока брокер недоступен, readiness возвращает 503, CLI-скрипты ждут соединения до 10 с.
После восстановления подписки возвращаются без рестарта: проверено E2E-тестом
с TCP-прокси и вручную на Docker Compose (readiness снова 200 через 7 с после старта RabbitMQ).
Переподключение не покрывает отмену подписки самим брокером при живом соединении (очередь
удалена) и молча потерянную публикацию без маршрута — это закрывают DEC-038 и DEC-039.

## DEC-021: Prisma 7 with raw SQL for critical statements

Status: Accepted
Дополнено v1.4 (DEC-060): миграции — `prisma/migrations`, клиент — `apps/api/src/infrastructure/database/generated/prisma`.

Context:
§11 требует Prisma. §21 требует `INSERT … ON CONFLICT DO NOTHING RETURNING`,
`SELECT … FOR UPDATE`, атомарный upsert счёта и `UPDATE` с условием `total_score >= amount`.

Decision:
Prisma 7.10.1: генератор `prisma-client` (CommonJS, клиент генерируется
в `src/infrastructure/database/generated`, в Git не хранится), driver adapter
`@prisma/adapter-pg` поверх собственного `pg.Pool` — его состояние отдаётся в метрики
`database_pool_connections`, ошибки соединений — в `database_connection_errors_total`.
Схема — `prisma/schema.prisma`, миграции — Prisma Migrate в
`src/infrastructure/database/migrations`; CHECK-ограничения дописаны в миграцию SQL-кодом,
потому что Prisma их не описывает. Запросы, от которых зависят идемпотентность
и конкурентность, написаны через `$queryRaw`/`$executeRaw` с tagged template: параметры
передаются отдельно, без конкатенации строк.

Alternatives:

- Только API Prisma Client: не выражает `ON CONFLICT DO NOTHING RETURNING`,
  `FOR UPDATE` и условный `UPDATE … RETURNING`.
- Batch-транзакция `$transaction([...])`: нельзя ветвиться по результату регистрации события.
- Другой ORM или query builder: §11 указывает Prisma.

Rationale:
SQL из §21 переносится один к одному и проверяется integration-тестами; Prisma остаётся
источником схемы и миграций.

Consequences:
Имена колонок в SQL не проверяет компилятор — их проверяют integration-тесты на реальном
PostgreSQL. Интерактивная транзакция ждёт соединение до 5 с и длится не дольше 15 с;
превышение (P2028) считается временной ошибкой.

## DEC-022: Whole-transaction retry on deadlock and serialization failure

Status: Accepted

Context:
§9.3, §21.6: deadlock и serialization failure нужно повторять ограниченно, всю транзакцию
целиком. Уровень изоляции — READ COMMITTED (§21.7).

Decision:
`TransactionRunner.run` выполняет работу в интерактивной транзакции READ COMMITTED и при
SQLSTATE `40P01` или `40001` повторяет её целиком до `DATABASE_TRANSACTION_MAX_RETRIES` раз
(по умолчанию 3, допустимо 0–10). Перед повтором номер n — пауза в целых миллисекундах,
случайная и равномерная от 0 до потолка min(500, 20 × 2^(n−1)) не включительно (full
jitter): при трёх повторах это до 19, 39 и 79 мс, а потолок 500 мс действует только
с шестого повтора. Каждая откатанная попытка, с любой ошибкой, увеличивает
`database_transaction_failures_total{operation, error_code}`; в лог `warn` с номером
попытки и задержкой пишется только попытка, за которой следует повтор, а итог обработки
события пишет consumer. После исчерпания повторов — временная ошибка сообщения
`DATABASE_TRANSACTION_FAILED` (DEC-007). (Пересмотрено 10.12.2026: раньше здесь был указан
разброс «20–500 мс», хотя нижняя граница — 0, а при настройках по умолчанию задержка не
больше 79 мс.) Порядок блокировок во всех обработчиках
одинаков: `processed_events` → строка ставки → строка счёта игрока.

Alternatives:

- Повтор только через retry-очередь: обычная гонка ждала бы 10 с вместо десятков миллисекунд.
- SERIALIZABLE: §21.7 не рекомендует включать его без обоснования.
- Повтор отдельного SQL-запроса: после ошибки транзакция уже откатана.

Rationale:
Deadlock — короткая гонка: повтор через десятки миллисекунд почти всегда успешен.

Consequences:
Проверено integration-тестами: настоящий deadlock двух транзакций (каждая держит
блокировку, нужную другой) — жертва повторяется один раз и выполняется; serialization
failure на каждой попытке исчерпывает 3 повтора (4 выполнения); ошибка ограничения не
повторяется.

## DEC-023: Event validation rules

Status: Accepted
Дополнено v1.4 (DEC-048): `betVersion` и `schemaVersion` вместо `eventVersion`, `eventType` сверяется с routing key, scale суммы — по валюте (DEC-056).
Дополнено (DEC-070): шаг 5 перенесён в транзакцию settlement — валюта проверяется по snapshot курсов на `settledAt`, а не по текущей конфигурации; до транзакции проверяется только формат кода.

Context:
§5.3 перечисляет проверки, но не задаёт форматы: версию UUID, вид временной метки,
допустимую запись сумм.

Decision:
Consumer проверяет сообщение до начала транзакции:

1. Тело — JSON-объект, иначе `MALFORMED_MESSAGE`.
2. Формат события (DEC-016): в исходном формате задания `eventId`, `eventType`,
   `eventVersion` и `occurredAt` берутся из свойств AMQP и очереди. В расширенном формате
   `eventType` совпадает с типом очереди, иначе `EVENT_TYPE_MISMATCH`.
3. DTO (class-validator, лишние поля отбрасываются), иначе `VALIDATION_FAILED`:
   - `eventId`, `betId`, `playerId` — UUID любой версии RFC 9562 в любом регистре, кроме
     Nil (`00000000-…`) и Max (`ffffffff-…`) UUID: они обозначают отсутствие идентификатора;
     до проверки UUID приводятся к нижнему регистру (DEC-040);
   - `eventVersion` — целое от 1 до 2147483647 (тип `INTEGER`);
   - `occurredAt`, `settledAt` — ISO 8601 с временем и часовым поясом, календарно корректные
     (`2026-12-10T10:00:00.000Z`), со смещением не больше ±15:59: больше не принимает
     `timestamptz` PostgreSQL. Строгая проверка ISO 8601 не пропускает и годы до 0100
     (в PostgreSQL нет года 0000);
   - `currency` — три заглавные латинские буквы;
   - `stake` — положительная, `winAmount` — неотрицательная десятичная строка
     `^(0|[1-9]\d{0,11})(\.\d{1,8})?$` (помещается в `NUMERIC(20,8)`); JSON-числа, знак,
     экспонента, пробелы и ведущие нули (`050.10`) не принимаются.
4. Время события, иначе `VALIDATION_FAILED` (`event-time.ts`): `occurredAt` не позже момента
   получения (`occurredAt:notInFuture`), `settledAt` не позже `occurredAt`
   (`settledAt:notAfterOccurredAt`) — оба с допуском 5 минут на расхождение часов источника и
   сервиса и на секундную точность AMQP timestamp, из которого берётся `occurredAt`
   исходного формата. Нижней границы нет: событие из DLQ можно вернуть и через дни (DEC-041).
5. Валюта есть в конфигурации курсов, иначе `UNSUPPORTED_CURRENCY`.
6. В транзакции: соответствие `playerId` ставке, версия события и допустимость перехода
   (DEC-009, DEC-024).

Alternatives:

- `ValidationPipe` Nest: работает в HTTP-конвейере, а события приходят из AMQP.
- JSON Schema (ajv): второй источник контракта рядом с DTO для Swagger.

Rationale:
DTO — единый источник контракта для валидации и для Swagger (схемы `BetSettledEventDto`,
`BetRollbackEventDto`).

Consequences:
Некорректные сообщения не доходят до БД и не повторяются. Значение, которое PostgreSQL не
сохранит (смещение `+16:00`), отклоняет валидация с `VALIDATION_FAILED`, а не база с
`DATABASE_CONSTRAINT_VIOLATION`: integration-тест проверяет, что PostgreSQL принимает все
смещения от −15:59 до +15:59, а смещения больше и год 0000 отклоняет. Ошибка валидации
перечисляет имена полей и нарушенных правил без значений из payload (DEC-028).

## DEC-024: Business conflicts go to the DLQ

Status: Accepted
Дополнено v1.4 (DEC-047): `STALE_EVENT_VERSION` → `STALE_BET_VERSION`, добавлены `BET_VERSION_CONFLICT` и `PLAYER_NOT_FOUND` (DEC-050); DLQ по типу события (DEC-049).

Context:
§8.4: несовместимый переход — «зафиксировать конфликт и отправить в DLQ/parking queue».
§12.4: повторный settlement или rollback с новым `eventId` не должен давать повторного
эффекта, конфликт должен быть обработан.

Decision:
Конфликт откатывает транзакцию (включая регистрацию `eventId`); сообщение отклоняется без
повтора и уходит в DLQ; в лог пишется `warn` `Bet state conflict, event sent to DLQ`
с кодом и деталями (статус ставки, применённая и пришедшая версии, игроки). Коды:

| Ситуация                                                                                      | Код                        |
| --------------------------------------------------------------------------------------------- | -------------------------- |
| `playerId` события не совпадает со ставкой                                                    | `PLAYER_MISMATCH`          |
| Версия события не новее применённой (повторный settlement v1, rollback после rollback)        | `STALE_EVENT_VERSION`      |
| Версия новее, но переход недопустим (settlement v2 для `SETTLED`, rollback для `ROLLED_BACK`) | `INVALID_STATE_TRANSITION` |
| `eventId` уже зарегистрирован с другим типом или содержимым (DEC-040)                         | `EVENT_ID_CONFLICT`        |

Отдельная parking queue не заводится: DLQ и код ошибки в логе и метриках достаточны для
разбора.

Alternatives:

- Подтверждать конфликт как дубликат: молча скрывает расхождение данных источника.
- Retry: конфликт не исчезает со временем.
- Отдельная parking queue: без процесса разбора ничем не отличается от DLQ.

Rationale:
Конфликт — расхождение данных у источника, которое должен разобрать человек; повтор
бессмыслен.

Consequences:
DLQ содержит и некорректные сообщения, и конфликты; причину по `eventId` показывает лог
(`errorCode`, `reason`), метрика `bet_event_dlq_total{error_code}` показывает распределение.
Конфликт поднимает алерт `DLQMessagesDetected` — это ожидаемо, он требует разбора.

## DEC-025: Leaderboard snapshot and query plans

Status: Accepted
Дополнено v1.4 (DEC-045): в рейтинге все `PLAYER` с регистрации, `currentPlayer` — из JWT `sub` (DEC-052); запросы и планы не изменились.

Context:
§10.3–10.6: топ-100 и позиция игрока — из одного снимка, сортировка и подсчёт в PostgreSQL,
проверка через `EXPLAIN (ANALYZE, BUFFERS)`.

Decision:
Три запроса (топ-100, строка игрока, позиция) выполняются в одной read-only транзакции
REPEATABLE READ (`TransactionRunner.readSnapshot`). Ранг в топе — индекс + 1, позиция — число
игроков выше по тому же порядку + 1 (запрос §10.4 без изменений). Колонки в `ORDER BY`
квалифицированы алиасом таблицы (`ps.total_score`).

Первая версия запроса топа писала `ORDER BY total_score DESC` при
`SELECT total_score::text AS total_score`: PostgreSQL сортировал по одноимённому
text-алиасу, то есть очки как строки («99» выше «130»), и не использовал индекс. Ошибку
нашёл integration-тест на 130 игроках; исправление подтверждено планом запроса.

`EXPLAIN (ANALYZE, BUFFERS)` на 100 021 игроке (PostgreSQL 18.7, Docker Compose, данные из
`npm run seed -- --mode database`):

| Запрос                                | План                                                | Время   | Buffers |
| ------------------------------------- | --------------------------------------------------- | ------- | ------- |
| Топ-100                               | Index Only Scan `idx_player_scores_leaderboard`     | 0.57 мс | 97      |
| Топ-100 до исправления                | Seq Scan + top-N heapsort                           | 51.1 мс | 829     |
| Строка игрока                         | Index Scan `player_scores_pkey`                     | 0.05 мс | 4       |
| Позиция игрока № 10                   | Bitmap Heap Scan по `idx_player_scores_leaderboard` | 0.12 мс | 9       |
| Позиция игрока № 100                  | Bitmap Heap Scan по `idx_player_scores_leaderboard` | 0.24 мс | 91      |
| Позиция игрока № 50 001               | Seq Scan                                            | 30.3 мс | 826     |
| Позиция последнего игрока (№ 100 021) | Seq Scan                                            | 27.5 мс | 826     |

Время ответа `GET /api/v1/leaderboard` на том же стенде (curl, медиана 7 запросов): 8 мс для
игрока № 10, 22 мс для № 50 001, 19 мс для № 100 021.

Замеры на 1 и 2 млн игроков (10.12.2026). Схема — из миграций, `player_scores` заполнена
напрямую SQL, очки равномерно от 0 до 100 000. Стенд: PostgreSQL 18.7 с `shared_buffers`
128 МБ, Docker Compose на 4 vCPU. Время — медиана 5 запусков `EXPLAIN (ANALYZE, TIMING OFF)`
на прогретом кэше; ответ API — медиана 7 запросов curl; нагрузку на API (10 параллельных
клиентов, 300 запросов случайных игроков) генерировала та же машина.

| Запрос                                          | 100 000 игроков    | 1 000 000 игроков | 2 000 000 игроков |
| ----------------------------------------------- | ------------------ | ----------------- | ----------------- |
| Топ-100 (Index Only Scan)                       | 0.07 мс            | 0.09 мс           | 0.11 мс           |
| Позиция № 10                                    | 0.15 мс            | 0.26 мс           | 0.23 мс           |
| Позиция № 100                                   | 0.53 мс            | 0.40 мс           | 0.41 мс           |
| Позиция на границе 1% (Bitmap Heap Scan)        | 1.4 мс             | 15.1 мс           | 26.7 мс           |
| Позиция в середине (Seq Scan)                   | 22 мс              | 86 мс             | 178 мс            |
| Позиция последнего (Seq Scan)                   | 16 мс              | 74 мс             | 152 мс            |
| Ответ API: № 10 / середина / последний          | 11 / 29 / 20 мс    | 7 / 85 / 77 мс    | 10 / 172 / 139 мс |
| API, случайные игроки, 10 параллельных клиентов | 148 rps, p95 0.1 с | 20 rps, p95 1.0 с | 9 rps, p95 2.3 с  |

Для середины и конца рейтинга PostgreSQL читает всю таблицу (Seq Scan, с миллиона игроков —
параллельный): стоимость растёт линейно с числом игроков, а пропускная способность API упирается в CPU
PostgreSQL. Топ-100 и позиции лидеров от размера почти не зависят.

Проверен вариант с двумя подсчётами вместо `OR`: `COUNT(*)` по `total_score > s` плюс
`COUNT(*)` по `total_score = s AND player_id < id`. Каждый подсчёт идёт Index Only Scan по
`idx_player_scores_leaderboard`, а ранги на всех замерах совпали с запросом §10.4. Верхние
позиции он ускоряет: граница 1% — 1.4 мс вместо 15.1 мс на миллионе, 2.9 мс вместо 26.7 мс
на двух. Для середины и конца рейтинга PostgreSQL выбирает тот же Seq Scan: 73 и 69 мс
против 86 и 74 на миллионе. Асимптотику вариант не меняет, поэтому запрос §10.4 оставлен
без изменений.

Alternatives:

- Оконная функция `ROW_NUMBER()` по всей таблице: всегда O(N).
- Загрузка игроков в Node.js и `findIndex()`: запрещено §10.6.
- Кэш ответа: устаревает.
- Два подсчёта по индексу вместо `OR`: быстрее только для верхних позиций (замеры выше).

Rationale:
Запросы из §10.3–10.4, проверенные планами; один снимок для двух частей ответа (§10.5).

Consequences:
Стоимость запроса позиции пропорциональна числу игроков выше. Если позиции запрашивают
равномерно по всему рейтингу, средний запрос читает половину таблицы: на 100 000 игроков —
десятки миллисекунд, на миллионе — около 80 мс CPU PostgreSQL на запрос (Known Limitations в
README). Путь масштабирования, от простого к сложному:

1. Реплики PostgreSQL для чтения рейтинга. Пропускная способность растёт с числом реплик,
   задержка — нет; снимок REPEATABLE READ работает и на реплике.
2. Кэш позиции игрока с TTL в несколько секунд. Снимает повторные запросы того же игрока,
   но позиция может отставать от счёта.
3. Предрасчёт рангов: таблица `player_id → rank`, которую раз в несколько секунд
   пересчитывает оконная функция (O(N log N) на пересчёт, O(1) на чтение). Топ-100 и
   позиция берутся из одного пересчёта — так сохраняется §10.5; отставание — до периода
   пересчёта.
4. Агрегаты по диапазонам очков, обновляемые в транзакции начисления: позиция — сумма
   счётчиков выше плюс подсчёт внутри своего диапазона. Точно и быстро, но строки счётчиков
   становятся точками конкуренции при частых начислениях.
5. Упорядоченная структура вне PostgreSQL (например, Redis sorted set: позиция за
   O(log N)), которую наполняет outbox из журнала. Точно и быстро, но это второй источник
   истины: его согласованность с журналом нужно поддерживать отдельно.

## DEC-026: HTTP errors and request ID

Status: Superseded by DEC-057 и DEC-052 (v1.4)
Что изменилось: ошибка — `{statusCode, code, message, details, requestId}`; identity — JWT `sub`, `X-Player-Id` только сверяется с ним. Правила `X-Request-Id` действуют.
Ранее: Accepted

Context:
Формат ошибок API и связь запроса с логами в документации не заданы.

Decision:

- Единый формат ошибки: `{statusCode, error, message, requestId}`. 400 — заголовок
  `X-Player-Id` отсутствует или не UUID; 503 — PostgreSQL недоступен или запрос не уложился
  в таймаут базы (DEC-036); 500 — прочие ошибки, без внутренних деталей (детали — только
  в логе).
- Ошибки разбора тела запроса (body-parser: слишком большое тело, неподдерживаемые
  кодировка или charset) — ошибки клиента: ответ с их статусом 4xx (413, 415, 400) и коротким
  сообщением, без записи в лог как ошибки сервиса и без `app_unhandled_errors_total`.
  Отличаются по полям пакета http-errors: статус 4xx и `expose: true`. Некорректный JSON
  Nest сам превращает в 400. (Добавлено 10.12.2026: до этого такие ошибки отвечали 500,
  писались в лог как «Unhandled HTTP error» и увеличивали `app_unhandled_errors_total`.)
- `X-Request-Id`: принимается входящий, если он соответствует `^[\w.:-]{1,128}$`, иначе
  генерируется UUID. Значение возвращается в заголовке ответа и в теле ошибки (`requestId`)
  и пишется в лог как `req.id` и `correlationId`: второе — у всех записей, сделанных во время
  запроса.
- Версионирование через URI (`/api/v1`), Swagger на `/api/docs` (JSON — `/api/docs-json`).
- Аутентификации нет (§17); `X-Player-Id` — идентификатор игрока, а не авторизация.

Alternatives:

- Стандартный формат ошибок Nest без `requestId`.
- RFC 9457 (`application/problem+json`).

Rationale:
По `requestId` из ответа клиент и оператор находят запрос в логах (поле `correlationId`).

Consequences:
Позицию любого игрока может запросить любой клиент: для публичного лидерборда это допустимо.

## DEC-027: Health checks and graceful shutdown

Status: Superseded in part by DEC-073 (v1.4)
Что изменилось: готовность API (`/health/ready` на порту 3000) зависит только от PostgreSQL и остановки; RabbitMQ в `checks.rabbitmq` — справочно, потому что API сообщений не потребляет. Готовность Worker-а — как здесь.
Ранее: Accepted
Дополнено v1.4 (DEC-060): API и Worker — разные процессы, у каждого свои `/health/live` и `/health/ready` (Worker — `WORKER_PORT`, 3002).

Context:
§22.5 описывает liveness и readiness, §8.2 — корректное закрытие соединений.

Decision:

- `GET /health/live` — 200, внешние зависимости не проверяются.
- `GET /health/ready` — 200 только если PostgreSQL отвечает на `SELECT 1` за 2 с, есть
  соединение с RabbitMQ, все consumers подписаны и остановка не началась; иначе 503.
  Проверка базы идёт через пул API (DEC-036). Пауза consumers из-за недоступной базы —
  не отказ RabbitMQ (`checks.database: down`, `checks.rabbitmq: up`); пауза из-за сбоя
  публикации — отказ RabbitMQ (DEC-037).
  Ответ — только статусы `{status, checks: {database, rabbitmq, shutdown}}`, без адресов
  и текстов ошибок. Пути вне префикса `/api`, не версионируются и не пишутся в лог запросов.
  Docker healthcheck приложения использует `/health/ready`.
- Graceful shutdown (SIGTERM/SIGINT): readiness сразу возвращает 503
  (`shutdown: in_progress`), consumers отменяются, сообщения, пришедшие после начала
  остановки, возвращаются брокеру, начатая обработка завершается в пределах
  `SHUTDOWN_TIMEOUT_MS` (15 с; `stop_grace_period` в Docker Compose — 30 с), затем
  закрываются каналы и соединение RabbitMQ, сервер метрик, Prisma и пул PostgreSQL.

Alternatives:

- `@nestjs/terminus`: дополнительная зависимость ради двух проверок.
- Readiness без проверки подписок: процесс с отвалившимся consumer считался бы готовым.

Rationale:
Readiness отражает способность выполнять обе обязанности сервиса: отвечать на API
и обрабатывать события.

Consequences:
Неподтверждённые при остановке сообщения брокер доставит повторно — это безопасно
(DEC-001). Проверено E2E-тестами с отключением PostgreSQL и RabbitMQ через TCP-прокси и
вручную на Docker Compose: readiness возвращает 503 через ~4 с после остановки зависимости
и 200 после её восстановления. Остановка посреди потока событий проверена E2E-тестом
`test/e2e/shutdown.e2e-spec.ts`: из 60 событий в обработке удерживаются 10 (prefetch);
после начала остановки у очереди сразу ноль consumers и readiness 503, остановка ждёт эти
10 и подтверждает их, пул PostgreSQL закрывается после них без ошибок, 50 событий остаются
в очереди, следующий экземпляр обрабатывает ровно их — без дубликатов и DLQ. Таймаут
остановки и закрытие каналов при ошибках проверены unit-тестами RabbitMQService.

## DEC-028: Structured logs without secrets

Status: Accepted

Context:
§22.2 задаёт поля и уровни логов, §22.10 — отсутствие секретов в логах.

Decision:
Pino через nestjs-pino, JSON в stdout. Поля:

- всегда: `timestamp` (UTC, ISO 8601), `level` (текстом), `message`, `service`,
  `environment`, `context`;
- HTTP: `req` (`id` — значение `X-Request-Id`, `method`, `url`), `correlationId` (то же
  значение, у всех записей во время запроса), `res.statusCode`, `durationMs`;
- обработка события: `eventId`, `eventType`, `betId`, `playerId`, `correlationId` (AMQP
  `correlationId`, иначе `messageId`, иначе `eventId`), `traceId` (из `traceparent`),
  `retryAttempt`, `redelivered`, `durationMs`, `contract` (`extended` или `original`,
  DEC-016);
- ошибки: `errorCode`, `action` (`retry`/`dead_letter`), `reason`, `errorName`, `errorMessage`.

Уровни:

| Ситуация                                                                                                                                                   | Уровень |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Обработанное событие, дубликат                                                                                                                             | `info`  |
| Ожидание settlement (`BET_NOT_FOUND`), конфликт состояния, повтор транзакции, разрыв версий, пауза consumers и отмена подписки брокером (DEC-037, DEC-039) | `warn`  |
| Ошибка инфраструктуры или постоянная ошибка сообщения (с `action: retry` или `dead_letter`)                                                                | `error` |
| Процесс не может продолжать работу                                                                                                                         | `fatal` |

Идентификаторы события попадают в контекст лога сразу после разбора JSON, до валидации,
и только если это корректные UUID: так и отклонённое событие находится по `eventId`.
Это добавлено после того, как observability-тест показал, что у событий, отклонённых
валидацией валюты, в логе нет `eventId`.

Ошибка запуска, в том числе неверная конфигурация, пишется одной строкой JSON в stderr
(`level: fatal`, `message: Application failed to start`, `errorName`, `errorMessage`): логгер
приложения к этому моменту ещё не создан. Nest по умолчанию печатает такую ошибку своим
текстовым логгером и сам завершает процесс, поэтому приложение создаётся с
`abortOnError: false` и `autoFlushLogs: false`: ошибка доходит до обработчика в `main.ts`.
CLI-скрипты так же печатают её строкой `Error: …`. (Пересмотрено 10.12.2026: раньше ошибку
конфигурации печатал текстовый логгер Nest со стеком.)

Секреты: заголовки HTTP в лог не попадают — сериализатор оставляет от запроса `id`,
`method` и `url`, от ответа `statusCode`; `authorization`, `cookie`, `proxy-authorization`
и `set-cookie` дополнительно скрыты через `redact` на случай изменения сериализатора.
Учётные данные в строках подключения внутри сообщений ошибок заменяются на `[REDACTED]`;
конфигурация не логируется.

Из содержимого события в лог попадает только то, что нужно для разбора, и только после
проверки формата:

| Поле лога                                           | Откуда                                  | Когда                                                                 |
| --------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------- |
| `eventId`, `betId`, `playerId`                      | идентификаторы события                  | всегда, если это корректные UUID                                      |
| `eventPlayerId`                                     | `playerId` события                      | `PLAYER_MISMATCH`                                                     |
| `eventVersion`, `appliedVersion`, `missingVersions` | версия события и версия ставки          | разрыв версий, `STALE_EVENT_VERSION`                                  |
| `currency`, он же в `errorMessage`                  | код валюты (три заглавные буквы, DTO)   | `UNSUPPORTED_CURRENCY`                                                |
| `settledAt`, `rateConfigVersion`                    | время расчёта и версия snapshot         | `UNSUPPORTED_CURRENCY`, `RATE_SNAPSHOT_NOT_FOUND`                     |
| `receivedEventType`                                 | `eventType` события, первые 50 символов | `EVENT_TYPE_MISMATCH`                                                 |
| `scoreAwarded`, `scoreDebited`, `score`, `amount`   | очки, рассчитанные из `winAmount`       | успешная обработка, `SCORE_OUT_OF_RANGE`, `SCORE_INVARIANT_VIOLATION` |
| `exchangeRateUsd`                                   | курс из конфигурации                    | успешный settlement                                                   |
| `messageId`                                         | свойство AMQP (не длиннее 255 байт)     | отчёт redrive из DLQ                                                  |

Не логируются: тело сообщения, `stake`, `winAmount`, `occurredAt` и `settledAt` в том виде,
в каком пришли, и значения полей, не прошедших валидацию: ошибка валидации перечисляет
только имена полей и нарушенных правил (`winAmount:isMoneyAmount`). Сообщение об ошибке
PostgreSQL содержит код и имя нарушенного ограничения, но не значения строки: Prisma не
передаёт `DETAIL` вида `Failing row contains (…)` (проверено на PostgreSQL 18). (Пересмотрено
10.12.2026: раньше здесь было написано, что значения из payload не логируются вовсе, хотя
очки, версии и код валюты в лог попадали.)

Alternatives:

- Логгер Nest по умолчанию: текстовый формат.
- winston: медленнее, а §22.1 рекомендует Pino.

Rationale:
Каждую запись можно найти по `eventId`, `betId` или `correlationId` (у HTTP — значение
`X-Request-Id`); одна цепочка повторов сохраняет `correlationId` и `traceId`.

Consequences:
Проверено E2E-тестами: успешная обработка, дубликат, ошибка, цепочка повторов с одним
`correlationId`, `X-Request-Id` в логах HTTP, отсутствие паролей из строк подключения
в логах и метриках.

## DEC-029: Metrics on a separate internal port

Status: Accepted
Дополнено v1.4 (DEC-060): метрики API — порт 9464, Worker — `WORKER_METRICS_PORT` (9465).

Context:
§22.10: `/metrics` нельзя открывать публичному интернету.

Decision:
`GET /metrics` обслуживает отдельный HTTP-сервер на `METRICS_PORT` (9464). В Docker Compose
порт не публикуется на хост: его читает только Prometheus во внутренней сети. На порту API
пути `/metrics` нет. Свой Prometheus registry на экземпляр приложения (тесты поднимают
несколько приложений в одном процессе). Метрики — §22.3 и дополнительно:
`http_requests_in_flight`, `app_unhandled_errors_total{source}`, `app_shutdown_in_progress`,
`app_ready`, `app_dependency_up{dependency}`, `app_consumers_paused{reason}` (DEC-037),
`database_pool_connections{pool,state}`, `database_pool_max_connections{pool}` (DEC-036),
`database_connection_errors_total`, `rabbitmq_errors_total{kind}` и стандартные метрики
Node.js (CPU, память, heap, event loop lag). Labels только с ограниченным набором значений:
тип события, код ошибки, исход, HTTP-статус, причина паузы, имя пула. Серии с известными
значениями labels создаются с нулём при старте: `rate()` и алерты видят их до первого
события. Бизнес-счётчики очков увеличиваются только после COMMIT.

Alternatives:

- `/metrics` на порту API за авторизацией: нужна система авторизации, которой нет (§17).
- prom-client через сторонний Nest-модуль: тот же результат с дополнительной зависимостью.

Rationale:
Сетевая изоляция проще и надёжнее авторизации для внутреннего endpoint.

Consequences:
С хоста метрики приложения видны через Prometheus (`http://localhost:9090`) или изнутри
контейнера. Проверено E2E: на порту API `/metrics` отвечает 404.

## DEC-030: Monitoring stack and alert rules

Status: Accepted
Дополнено v1.4 (DEC-049, DEC-060): API (`api:9464`) и Worker (`worker:9465`) — цели одного job `tournament-betting` с меткой `component`; правила, их тесты и дашборд — на очередях `bet.events.queue`, `bet.retry.*.queue`, `bet.settled.dlq`, `bet.rollback.dlq`; подавление в Alertmanager учитывает `component`: отказ одного процесса не глушит симптомы другого. Файлы — в `infrastructure/prometheus` и `infrastructure/alertmanager`.

Context:
§22.1, §22.6–22.10: Prometheus, Grafana, Alertmanager, экспортеры PostgreSQL и RabbitMQ;
пороги — стартовые и демонстрационные.

Decision:

- RabbitMQ — встроенный plugin `rabbitmq_prometheus`, путь `/metrics/per-object` (метрики по
  каждой очереди). PostgreSQL — postgres_exporter под отдельной ролью `postgres_exporter`
  с правами `pg_monitor`; ожидания блокировок считает дополнительный запрос
  (`--extend.query-path`), потому что встроенные коллекторы считают только взятые блокировки.
- 27 правил в `docker/prometheus/alerts.yml` (22 алерта, у пяти — уровни warning и critical);
  список и условия — README, раздел «Алерты». У каждого правила есть тест
  `promtool test rules`, в котором оно срабатывает, и тесты, где оно молчит: пороги, `for`,
  минимальный объём, исключения. Решения, которые не видны из таблицы:
  - `PostgresDown` и `RabbitMQDown` смотрят и на экспортер или брокер, и на
    `app_dependency_up`: недоступность с точки зрения приложения видна, даже если экспортер
    исправен. Отказ самого postgres_exporter — отдельный warning `PostgresExporterDown`:
    мониторинг базы не работает, но база может быть исправна. Пересмотрено 10.12.2026:
    раньше отказ экспортера давал critical `PostgresDown` при работающей базе;
  - `DLQMessagesDetected` срабатывает на новые события в DLQ
    (`increase(bet_event_dlq_total[5m]) > 0`, без `for`), а не на непустую DLQ.
    Пересмотрено 10.12.2026: прежнее условие горело, пока DLQ не очищена, и новые события
    в уже непустой DLQ не давали нового уведомления. Неразобранную DLQ показывает
    `DLQNotEmpty` уровня info;
  - `BET_NOT_FOUND` исключён из `EventProcessingErrorsHigh`: это штатное ожидание
    settlement, а не ошибка; если ставка не появится, сработает `DLQMessagesDetected`;
  - `ConsumerUnavailable` срабатывает и когда очереди нет вовсе (`absent()`);
  - `DiskSpaceLow` считается по диску RabbitMQ: node_exporter в окружении нет, а тома
    PostgreSQL и RabbitMQ лежат на одном Docker-хосте;
  - доли и квантили требуют минимального объёма за 5 минут — столько наблюдений, чтобы порог
    соответствовал хотя бы одному плохому. Пересмотрено 10.12.2026: без этого одна ошибка
    из двух событий давала critical;
  - мета-алерты о самом мониторинге (добавлены 10.12.2026): без них остановленный Prometheus,
    невычисляемые правила или недоставленные уведомления выглядели бы как тишина.
- Alertmanager: маршруты по severity — `critical` (`group_wait` 10 с, повтор раз в час),
  `warning` (30 с, повтор раз в 4 часа), `info` — только в интерфейсе, без уведомлений.
  В `equal` правил подавления — все метки, которые различают экземпляры алерта (`job`,
  `instance`, `vhost`, `queue`, `event_type`, `pool`). Пересмотрено 10.12.2026: раньше там
  были только `alertname`, `service`, `queue`, и critical `EventProcessingErrorsHigh` по
  `bet.settled` глушил warning по `bet.rollback`. Адреса получателей не хранятся в конфиге:
  Docker Compose записывает `ALERT_WEBHOOK_URL` и `ALERT_HEARTBEAT_URL` в файлы, которые
  читает `url_file`.
- Сердцебиение: `Watchdog` идёт отдельным маршрутом (`group_wait` 0, повтор каждую минуту),
  `alert-receiver` работает как dead man's switch (README, раздел «Алерты»). Отсчёт идёт и
  от старта: путь уведомлений, который так и не заработал, — тоже потеря сердцебиения.
- Серии с известными значениями меток инициализируются нулём при старте: события, retry,
  DLQ, ошибки RabbitMQ, сбои транзакций (для чтения рейтинга — только инфраструктурные
  коды), запросы, задержка и ошибки Leaderboard API для статусов 200, 400, 500, 503.
  `rate()` и `increase()` видят первое срабатывание после старта, панели показывают ноль,
  а не «No data».
- Grafana: один provisioned-дашборд с разделами §22.9 и строкой Alerts (активные алерты,
  кроме `Watchdog`); алерты Grafana не используются — правила живут в Prometheus.

Alternatives:

- Отдельный rabbitmq_exporter: plugin встроен в брокер и поддерживается его командой.
- Алерты Grafana вместо Prometheus: §22.1 предлагает Alertmanager.
- Порог по числу ошибок вместо доли с минимальным объёмом: не зависит от трафика, но при
  большом трафике срабатывает на нормальный фон ошибок.
- `Watchdog` в получатель без интеграций (`null`): алерт есть, но его пропажу никто не
  заметит.

Rationale:
Правила используют фактически собранные серии. Правила проверяет `promtool test rules`,
маршрутизацию — `amtool config routes test`, подавление — отдельный Alertmanager с тем же
конфигом, которому тест отправляет набор алертов и проверяет, какие подавлены
(`npm run test:alert-inhibition`); на прежнем `equal` этот тест падает.

Consequences:
Пороги демонстрационные и требуют подбора под нагрузку. Проверено вручную на Docker Compose:
остановка PostgreSQL и RabbitMQ даёт `PostgresDown`/`RabbitMQDown` → маршрут
`critical-notifications` → уведомление в `alert-receiver`, после восстановления — resolved;
сообщения в DLQ дают `DLQMessagesDetected` → `warning-notifications`. После пересмотра
10.12.2026 проверено вручную: остановка PostgreSQL на 2 минуты — `PostgresDown` активен,
`ConsumerUnavailable` подавлен; остановка postgres_exporter — только `PostgresExporterDown`
(warning); конфликт `eventId` — `DLQMessagesDetected` с `error_code="EVENT_ID_CONFLICT"`.

Мета-алерты, сердцебиение и нулевые серии проверены вживую на Docker Compose (чистые тома):
все 27 правил вычисляются без ошибок (`/api/v1/rules`, health `ok`), серии, на которых
построены мета-алерты, собираются с обеих целей `prometheus` и `alertmanager`, вне сбоя
срабатывает только `Watchdog`. Первый самосбор Prometheus появляется примерно через 20 с
после старта, поэтому мета-алерты по нему вычисляются не сразу. `alert-receiver` получил
сердцебиение через секунды после старта; с `ALERT_HEARTBEAT_TIMEOUT_SECONDS=90` остановка
Alertmanager дала `Alerting pipeline heartbeat lost` (100 с без сердцебиения), запуск —
`restored` через 47 с.
После перезапуска приложения все 72 запроса панелей дашборда возвращают данные; пусто только
в «Firing alerts», где нет сработавших алертов, кроме `Watchdog`.

## DEC-031: Observability scope limits

Status: Accepted

Context:
§22.1 упоминает OpenTelemetry, §22.4 — CPU, память и диск PostgreSQL. §22.8 разрешает сделать
трассировку минимальной при наличии корреляции логов.

Decision:

- Трассировка: producer передаёт W3C `traceparent` в заголовке AMQP, при retry заголовок
  сохраняется, consumer пишет `traceId` в лог. OpenTelemetry SDK, collector и хранилище трасс
  не разворачиваются.
- CPU и память контейнеров (в том числе PostgreSQL) не собираются: в окружении нет
  cAdvisor и node_exporter. Метрики PostgreSQL ограничены postgres_exporter: соединения,
  транзакции, deadlocks, блокировки, размер БД и таблиц.

Alternatives:

- OpenTelemetry SDK + collector + Jaeger/Tempo: ещё три компонента в окружении тестового
  задания.
- cAdvisor/node_exporter: метрики хоста и контейнеров, зависящие от платформы Docker.

Rationale:
Корреляция событий решена логами (`eventId`, `correlationId`, `traceId`); остальное не
меняет поведение сервиса и добавляет инфраструктуру.

Consequences:
Распределённых spans нет. Трассировку можно добавить, не меняя контракт: контекст уже
передаётся в `traceparent`.

## DEC-032: Docker images and local environment

Status: Accepted
Дополнено v1.4 (DEC-060): `infrastructure/docker/backend.Dockerfile` на pnpm. Один образ `runtime` для API (CMD по умолчанию), Worker (`command` сервиса `worker`) и CLI (`node apps/api/dist/scripts/<имя>.js`); `migrator` содержит только пакеты Prisma CLI; production-зависимости — `pnpm install --prod --frozen-lockfile --ignore-scripts` вместо `--omit=dev --omit=optional`. Пользователей процессов создаёт сервис `db-users` (DEC-061); вне Docker миграции применяет `pnpm db:migrate`.
Дополнено v1.4 (DEC-067): пользователей RabbitMQ создаёт сервис `rabbitmq-users`; команды с RabbitMQ в контейнере — сервис `cli` (профиль `cli`, `docker compose run --rm cli …`).
Дополнено (DEC-075): `pnpm install --prod` ставил в образ необязательные peer `@prisma/client` — Prisma CLI и TypeScript; после установки остаются только пакеты, достижимые из зависимостей приложений, а CI проверяет, что `prisma`, `typescript` и `node_modules/.bin` в образ не попали.

Context:
§14: приложение, PostgreSQL и RabbitMQ в Docker Compose, именованные volumes, health checks,
отдельная сеть, явные версии образов.

Decision:

- Многоэтапный Dockerfile: `runtime` — скомпилированный код и только production-зависимости,
  пользователь `node`, `NODE_ENV=production`; `migrator` — Prisma CLI и миграции, сервис
  `migrate` применяет их один раз (`prisma migrate deploy`), приложение стартует после его
  успешного завершения.
- Production-зависимости ставятся с `--omit=dev --omit=optional`: Prisma CLI и TypeScript
  в lock-файле помечены `devOptional` (dev-зависимости и одновременно необязательные peer
  `@prisma/client`), без `--omit=optional` они попали бы в образ. Единственная прочая
  необязательная зависимость — `pg-cloudflare`, нужная только в Cloudflare Workers.
- Образы закреплены версиями: `node:22.24.0-alpine3.25`, `postgres:18.7-alpine3.25`,
  `rabbitmq:4.3.8-management-alpine`, `prometheuscommunity/postgres-exporter:v0.21.1`,
  `prom/prometheus:v3.16.0`, `prom/alertmanager:v0.35.1`, `grafana/grafana:13.3.3`.
- Все сервисы в одной сети `backend` без фиксированного `name:`: Compose строит её имя
  из имени проекта (`tournament-betting_backend`). Копия стека, запущенная с другим именем
  проекта (`docker compose -p`), получает свою сеть, и `postgres` с `rabbitmq` не
  разрешаются в контейнеры соседнего стека. С фиксированным именем при проверке запуска
  из чистого клона рядом с работающим стеком миграции второй копии ушли в чужую базу.
- На хост публикуются API (3000), PostgreSQL, RabbitMQ AMQP и management UI, Prometheus,
  Alertmanager, Grafana; порт метрик приложения — нет.
- Тестовая инфраструктура — в профиле `test` на других портах и с данными в tmpfs (DEC-033).

Alternatives:

- `prisma migrate deploy` при старте приложения: в образ приложения попал бы Prisma CLI,
  а несколько экземпляров запускали бы миграции одновременно.
- Testcontainers: см. DEC-033.

Rationale:
Минимальный runtime-образ, воспроизводимые версии, миграции отдельно от приложения.

Consequences:
Перед запуском приложения вне Docker миграции применяются вручную (`npm run
prisma:migrate:deploy`).

## DEC-033: Test infrastructure

Status: Accepted
Дополнено v1.4 (DEC-060): команды — `pnpm test:unit|test:integration|test:e2e`.

Context:
§12.2–12.3: integration- и E2E-тесты на реальных PostgreSQL и RabbitMQ без production-данных;
§21.11: сбои на промежуточных шагах транзакции без production endpoint для падений.

Decision:

- Отдельные контейнеры `postgres-test` и `rabbitmq-test` (профиль `test` Docker Compose,
  порты 55432 и 55672, данные в tmpfs) и файл `.env.test`. Глобальная подготовка тестов
  отказывается запускаться, если имя БД или пользователь RabbitMQ не оканчиваются на `_test`,
  и применяет миграции.
- Failpoints — тестовые подклассы репозиториев, подменяемые через DI Nest: ошибка после
  регистрации события, после вставки в журнал, при обновлении счёта, удержание блокировки
  строки до сигнала теста, удержание всех начислений (тест остановки знает, сколько
  сообщений в обработке). Удержание блокировки и `pg_blocking_pids` доказывают, что вторая
  транзакция действительно ждала блокировку, а не выполнилась позже по времени.
- Integration- и E2E-тесты очищают общие таблицы и очереди, поэтому файлы идут строго по
  одному: `maxWorkers: 1` в конфигурациях Jest (Пересмотрено 10.12.2026: раньше это держалось
  только на флаге `--runInBand` в npm-скриптах, и `npx jest` без флага запускал файлы
  параллельно). Запуск с `--maxWorkers` больше 1 останавливается в `setupFiles`: Jest задаёт
  `JEST_WORKER_ID` больше 1 только параллельным worker'ам.
- Отказы зависимостей в E2E моделируются TCP-прокси между приложением и
  PostgreSQL/RabbitMQ: тест разрывает и восстанавливает соединения, не трогая контейнеры.
- Jest компилирует тесты в CommonJS (`tsconfig.jest.json`): сгенерированный Prisma-клиент
  загружает wasm-компилятор запросов через `import()`, который Jest без
  `--experimental-vm-modules` не поддерживает; с CommonJS TypeScript превращает его в `require()`.
- Логи в тестах читаются из памяти: модуль логгера принимает поток-назначение по токену
  `LOG_DESTINATION`. nestjs-pino создаёт корневой логгер один раз на процесс (в Jest — на
  файл тестов), поэтому файл использует один общий буфер и очищает его перед каждым тестом.

Alternatives:

- Testcontainers: требует доступа к Docker из процесса тестов и замедляет каждый запуск
  (§12.3 допускает оба варианта).
- Остановка контейнеров для проверки отказов: медленно и ломает параллельные запуски.
- HTTP endpoint для искусственных сбоев: запрещено §21.11.

Rationale:
Быстрый повторяемый запуск на изолированных данных; сбои вызываются в точно заданном месте.

Consequences:
Перед integration- и E2E-тестами нужно поднять тестовую инфраструктуру (README, «Running
Tests»). Тесты проверены мутациями: при отключении блокировки строки, регистрации события,
проверки баланса при `DEBIT` или атомарного upsert соответствующие тесты падают. Так же
проверены тесты исправлений 10.12.2026: без сравнения отпечатков (DEC-040), с routing key
входящего сообщения у копии для повтора (DEC-038), с чтением рейтинга в пуле событий
(DEC-036), с подтверждением в DLQ до publisher confirm копии (DEC-041) и без обработки
ошибок разбора тела запроса (DEC-026) соответствующие тесты падают. Отказы брокера
(удалённая очередь, публикация в обход `bet.events`) E2E-тесты создают через отдельное
служебное соединение (`test/support/broker.ts`). Unit-тесты RabbitMQService проверены 25
мутациями (без ожидания сообщений при остановке, без отмены подписки, пришедшей во время
паузы, без обработчика ошибок служебного канала и т.д.): каждую ловит хотя бы один тест,
кроме одной поведенчески эквивалентной. Тест остановки падает без ожидания начатой обработки
и без отмены подписок. Запуск с `--maxWorkers=2` проверен: второй worker останавливается с
сообщением о последовательном запуске.

## DEC-034: Producer CLI and seed script

Status: Accepted
Дополнено v1.4 (DEC-058): утверждение «публичного API для публикации нет» больше не верно: ADMIN публикует через `POST /api/v1/dev-tools/events/*` тем же Producer.

Context:
§1 требует собственный Producer тестовых событий; §17 допускает seed-скрипты.

Decision:
`BetEventProducer` — часть модуля `events`: строит события (недостающие поля заполняются
UUID, версией и текущим временем), публикует в `bet.events` с publisher confirm,
`messageId = eventId`, `traceparent`. Payload не валидирует: так можно отправить заведомо
некорректное событие и проверить DLQ. CLI-скрипты `publish:settled`, `publish:rollback`
и `seed` используют тот же Producer; команды и параметры — README, раздел 13.

Вывод CLI рассчитан на передачу другой программе: результат — JSON в stdout, логи —
в stderr и по умолчанию только `warn` и выше. Уровень логов CLI задаёт отдельная переменная
`CLI_LOG_LEVEL`, а не `LOG_LEVEL`: в контейнере приложения `LOG_LEVEL=info`, и
`docker compose exec` получал бы десяток строк лога. Неизвестная опция отклоняется до
подключения к RabbitMQ и PostgreSQL; неверное значение известной опции (`--count abc`)
проверяется уже после подключения.

`seed --mode database` пишет в таблицы в обход обработчиков, поэтому при
`NODE_ENV=production` отказывается работать: синтетические ставки не должны случайно
попасть в рабочую базу. Образ приложения запускается с этим значением, и в контейнере режим
включается явно.

Alternatives:

- RabbitMQ management UI для публикации: нет publisher confirm и вспомогательных полей.
- SQL-скрипт для массовых данных: дублировал бы правила согласованности таблиц.

Rationale:
Тесты, CLI и ручная проверка используют один и тот же код публикации.

Consequences:
Producer входит в приложение, но публичного API для публикации нет — только CLI и тесты.
Возврат событий из DLQ — отдельная команда `dlq:redrive` (DEC-041).

## DEC-035: Continuous Integration

Status: Accepted
Дополнено v1.4 (DEC-060, §33.5): шаги — командами pnpm. Задачу `audit` заменила `security`: gitleaks по всей истории git и `pnpm audit` с той же политикой. Новая задача `migrations`: `prisma validate` и `prisma migrate diff --exit-code` на shadow database — миграции дают ровно `schema.prisma`. `monitoring` проверяет и подавление уведомлений, `docker` — точки входа API и Worker в runtime-образе. pnpm ставится через corepack по полю `packageManager` (`pnpm/action-setup` работал на снятом с поддержки Node.js 20): `setup-node` без кеша → `corepack enable && corepack install` → `setup-node` с `cache: pnpm`; в `security` и `monitoring` кеш выключен. Все действия работают на Node.js 24: `actions/checkout@v5`, `actions/setup-node@v5`, `actions/upload-artifact@v7` (v5 ещё на Node.js 20); gitleaks запускается образом Docker, а не действием. Список задач — README, раздел 12.

Context:
§16 (этап 8): GitHub Actions CI.

Decision:
Workflow `.github/workflows/ci.yml`:

- `quality`: `npm ci`, проверка форматирования, ESLint, typecheck, сборка, unit-тесты;
- `audit`: `npm audit` по `package-lock.json` — дерево образа приложения без уязвимостей уровня
  moderate и выше, всё дерево без уровня high и critical (DEC-043);
- `integration-e2e`: PostgreSQL и RabbitMQ как service containers с теми же именами БД
  и пользователей, что в `.env.test`; миграции; integration- и E2E-тесты;
- `monitoring`: `promtool check config`, `promtool test rules`, `amtool check-config`
  и проверка маршрутизации алертов (инструменты берутся из образов `docker-compose.yml`,
  поэтому версии совпадают с локальным стеком);
- `docker`: сборка образов `runtime` и `migrator` из `Dockerfile`.

Каталог проекта задаёт переменная `PROJECT_DIR` (по умолчанию `.`): от неё зависят рабочий
каталог шагов, ключ кэша npm, путь к отчёту о покрытии и контекст сборки образов. PostgreSQL
в `integration-e2e` считается готовым по TCP (`pg_isready -h 127.0.0.1`): тесты подключаются
по TCP, а сокет становится доступен раньше.

Alternatives:

- Поднимать Docker Compose в CI: медленнее, а service containers GitHub Actions дают те же
  образы с health checks.

Rationale:
Каждый push проверяет код, бизнес-сценарии на реальной инфраструктуре, конфигурацию
мониторинга, известные уязвимости зависимостей и то, что образы собираются.

Consequences:

- GitHub читает workflow только из `.github/workflows` в корне репозитория: файл рассчитан на
  репозиторий, корнем которого является этот проект. Если проект лежит в подкаталоге, файл
  переносится в корневой `.github/workflows`, а в `PROJECT_DIR` указывается подкаталог.
- Workflow проверен actionlint 1.7.12 (с shellcheck), шаги — локально теми же командами.

## DEC-036: Separate connection pools and database timeouts

Status: Accepted (10.12.2026)
Дополнено v1.4 (DEC-049): один consumer общей очереди, `RABBITMQ_PREFETCH` принимает только 1.

Context:
Первая версия работала с одним пулом на 10 соединений без таймаутов на стороне PostgreSQL.
Транзакция, ждущая чужую блокировку строки (например, её держит зависшая сессия или ручной
запрос в `psql`), ждала бесконечно и занимала соединение. Когда обработка событий занимала
весь пул, HTTP API ждал соединения вместе с ней и лидерборд отвечал 503 при работающей базе.
Соединение, оборванное без закрытия (сеть, NAT), обнаруживалось только системным TCP
keepalive — через два часа.

Decision:

- Два пула node-postgres под одним `PrismaService`: `events` — транзакции обработки событий
  (`DATABASE_POOL_MAX`, по умолчанию 20), `api` — чтение рейтинга и проверка readiness
  (`DATABASE_API_POOL_MAX`, по умолчанию 10). `TransactionRunner.readSnapshot` выполняется
  в пуле `api`; проверка базы во время паузы consumers (DEC-037) — в пуле `events`.
- `DATABASE_POOL_MAX` не меньше 2 × `RABBITMQ_PREFETCH`: каждое неподтверждённое сообщение
  двух consumers обрабатывается в своей транзакции. Меньшее значение отклоняется при старте.
- Каждое соединение открывается с параметрами сессии: `lock_timeout`
  (`DATABASE_LOCK_TIMEOUT_MS`, 5 с), `statement_timeout` (`DATABASE_STATEMENT_TIMEOUT_MS`,
  10 с), `idle_in_transaction_session_timeout` 30 с, `application_name` вида
  `tournament-betting:events`; TCP keepalive через 10 с простоя. Значение 0 — параметр не
  передаётся, действует настройка сервера.
- Сработавший таймаут (SQLSTATE `55P03`, `57014`, `25P03`; Prisma `P1008` и истёкшая
  транзакция `P2028`) — `DATABASE_TIMEOUT`: временная ошибка с ограниченным retry, а не
  недоступность базы — база отвечает. HTTP API отвечает 503.
- Метрики пулов и алерт `DatabasePoolExhausted` — с label `pool`.

Alternatives:

- Один пул большего размера: обработка событий всё равно может занять его целиком.
- `SET LOCAL lock_timeout` в каждой транзакции: лишний запрос на транзакцию, и чтение
  рейтинга тоже пришлось бы ограничивать отдельно.
- Считать таймаут недоступностью базы и ставить consumers на паузу: база отвечает, а
  блокировка, вероятнее всего, держится на одной строке — пауза остановила бы обработку всех
  событий из-за одной ставки.

Rationale:
Таймаут ограничивает время, на которое одна транзакция занимает соединение, а раздельные
пулы гарантируют, что лидерборд отвечает, пока обработка событий упирается в блокировки.
`application_name` показывает в `pg_stat_activity`, какой пул держит соединение или
блокировку.

Consequences:

- Событие, которое ждёт блокировку дольше 5 с, уходит на retry, после исчерпания попыток —
  в DLQ, откуда его возвращает команда `dlq:redrive` (DEC-041).
- Запрос рейтинга дольше 10 с прерывается с ответом 503: при росте данных порог
  пересматривается вместе с планами запросов (DEC-025).
- Процесс открывает до `DATABASE_POOL_MAX + DATABASE_API_POOL_MAX` соединений (30 по
  умолчанию; `max_connections` PostgreSQL по умолчанию — 100).
- Проверено integration-тестами: параметры сессии обоих пулов, `55P03` при удержанной
  блокировке строки (ничего не применено, повтор после снятия блокировки проходит), `57014`
  в обоих пулах, лидерборд отвечает при занятом пуле событий; E2E — таймаут блокировки
  ведёт к retry без паузы consumers, событие обработано. Вручную на Docker Compose: оба пула
  видны в `pg_stat_activity` под своими именами.

## DEC-037: Consumer pause while a dependency is unavailable

Status: Accepted (10.12.2026)

Context:
Первая версия считала недоступность PostgreSQL временной ошибкой события: повтор через
retry-очередь, после `RABBITMQ_MAX_RETRIES` попыток — DLQ. Отказ базы дольше ~50 с
отправлял в DLQ все события, пришедшие за это время, а средства вернуть их не было. Если не
удавалось опубликовать копию для повтора, оригинал возвращался в очередь с задержкой 1 с без
ограничения числа возвратов: при долгом сбое публикации — бесконечный цикл без метрики
и алерта.

Decision:

- `DATABASE_UNAVAILABLE` (соединение не получено или оборвано) — не ошибка события. Consumer
  ставит на паузу все consumers процесса с причиной `database` (basic.cancel: брокер
  перестаёт присылать сообщения) и возвращает сообщение в очередь (`nack` с requeue через
  1 с) без изменения `x-retry-attempt`. Уже полученные процессом сообщения (в пределах
  prefetch) проходят тот же путь.
- `ConsumptionGuard` проверяет базу запросом `SELECT 1` через пул `events` с задержкой 1, 2,
  4, затем каждые 5 с (таймаут проверки 3 с) и снимает паузу, когда проверка проходит. Если
  пауза с той же причиной началась меньше чем через минуту после снятия предыдущей, задержка
  начинается с большего значения: проверка проходит, а обработка снова падает — без этого
  consumers включались бы и выключались с минимальным интервалом.
- Копию для повтора опубликовать не удалось (нет подтверждения, канал закрыт, сообщение
  не маршрутизировано — DEC-038) — пауза с причиной `publisher`, оригинал возвращается
  в очередь. Пауза снимается, когда канал публикации подключён, брокер не блокирует
  соединение и топология объявлена заново (удалённая очередь или привязка восстановлены);
  задержка проверки — 1–30 с.
- Consumers снова подписываются, когда сняты все причины паузы. Метрика
  `app_consumers_paused{reason}`; в логе — `Consumers paused`, раз в минуту
  `Consumers are still paused`, затем `Database is available again` или
  `RabbitMQ publishing is available again` и `Consumers resumed`.
- Readiness: пауза из-за базы — `checks.database: down` при `checks.rabbitmq: up`, из-за
  публикации — `checks.rabbitmq: down`. Алерт `ConsumerUnavailable` подавляется при
  `PostgresDown`: consumers сняты намеренно.

Alternatives:

- Больше попыток или длиннее задержка retry: отказ дольше окна всё равно уходит в DLQ,
  а каждое событие проходит лишние круги через retry-очередь.
- Не подтверждать сообщение, пока база недоступна: consumer продолжает получать сообщения
  до prefetch, состояние не видно в метриках и readiness, обрыв канала всё равно возвращает
  их в очередь.
- Уменьшить prefetch до 0: в RabbitMQ `basic.qos` с prefetch 0 означает «без ограничения»,
  а не «не присылать».
- Завершить процесс и положиться на перезапуск: перезапуск не чинит базу и превращается
  в цикл рестартов, вместе с процессом пропадает HTTP API.
- Отдельная parking-очередь для событий, не обработанных из-за базы: ещё одна очередь
  и процедура возврата, а события всё равно ждут базу.

Rationale:
Недоступность зависимости — состояние процесса, а не свойство события: правильная реакция —
перестать брать работу, а не расходовать попытки. basic.cancel — штатный способ остановить
доставку; сообщения остаются в durable-очереди. `SELECT 1` дёшев и проверяет именно тот пул,
соединения которого нужны consumers.

Consequences:

- Отказ PostgreSQL любой длительности не отправляет события в DLQ и не расходует попытки.
  Проверено E2E-тестом (сообщение остаётся в очереди, consumers сняты, DLQ и retry не
  меняются, после восстановления событие обработано) и вручную на Docker Compose: база
  остановлена на ~2,5 минуты, три опубликованных события ждали в очереди и обработаны через
  несколько секунд после её запуска, DLQ не изменилась, `ConsumerUnavailable` подавлен.
- Событие, которое само рвёт соединение с базой (например, его запрос роняет серверный
  процесс PostgreSQL), после каждой паузы возвращается в очередь, а не в DLQ: пауза попытки
  не считает (Known Limitations README).
- Во время паузы события копятся в очередях: это видно на панелях очередей и в
  `QueueBacklogHigh`.
- Пауза действует внутри процесса: при нескольких экземплярах каждый снимает свои consumers
  сам.

## DEC-038: Mandatory publishing and the canonical retry routing key

Status: Accepted (10.12.2026)
Дополнено v1.4 (DEC-049): копия для повтора публикуется в `bet.retry` с ключом задержки, исходный ключ типа события — в заголовке `CC`.

Context:
Publisher confirm означает, что брокер принял сообщение, а не что оно попало хотя бы в одну
очередь: публикация без подходящей привязки (удалённая очередь, опечатка в routing key)
подтверждается и теряется. Первая версия публиковала без флага `mandatory`. Кроме того,
копия для повтора публиковалась с routing key входящего сообщения: событие, опубликованное
прямо в очередь через default exchange (routing key — имя очереди), не находило привязки
в `bet.events.retry`. Копия терялась, а оригинал подтверждался — событие пропадало без следа.

Decision:

- Каждая публикация (события Producer'а, копии для повтора, возврат из DLQ) идёт с флагом
  `mandatory` и новым заголовком `x-publish-id`. Если ни одна очередь не приняла сообщение,
  брокер возвращает его (basic.return) раньше подтверждения той же публикации; сервис
  находит возврат по `x-publish-id` и завершает публикацию ошибкой `UnroutableMessageError`
  (метрика `rabbitmq_errors_total{kind="publish_unroutable"}`).
- Копия для повтора публикуется с каноническим routing key типа события (`bet.settled` или
  `bet.rollback`), а не с ключом входящего сообщения: после TTL она возвращается в очередь
  своего типа, каким бы путём ни пришёл оригинал.
- `x-publish-id` и заголовки dead-lettering брокера (`x-death`, `x-first-death-*`,
  `x-last-death-*`) в повторную публикацию не копируются.
- Неудачная публикация копии ставит consumers на паузу, оригинал возвращается в очередь
  (DEC-037).

Alternatives:

- Alternate exchange для немаршрутизируемых сообщений: сообщение не теряется, но
  публикующий не узнаёт об ошибке, а у alternate exchange появляется своя очередь, которую
  нужно разбирать.
- Оставить routing key входящего сообщения и запретить публикацию в обход `bet.events`:
  контракт задания такой публикации не запрещает, а нарушение по-прежнему вело бы к тихой
  потере.
- Находить возврат по `messageId`: у копии и оригинала он одинаковый, как и у повторных
  публикаций одного события; идентификатор публикации однозначен.

Rationale:
Гарантия at-least-once требует, чтобы подтверждённая публикация означала «сообщение
в очереди». RabbitMQ отправляет basic.return раньше basic.ack той же публикации, поэтому к
моменту подтверждения возврат уже известен.

Consequences:

- Немаршрутизируемая публикация — ошибка у публикующего: CLI печатает `Error: …`, consumer
  встаёт на паузу. Проверено E2E: публикация с неизвестным routing key завершается
  `UnroutableMessageError` и метрикой; событие, опубликованное через default exchange прямо
  в `bet.rollback.queue`, проходит повтор и применяется (с прежним ключом копии этот тест
  падает); удалённая retry-очередь даёт паузу `publisher`, восстановление топологии
  и обработку события. Вручную на Docker Compose: rollback с UUID в верхнем регистре,
  опубликованный через default exchange, дождался settlement через retry и применён.
- `mandatory` не защищает сообщения, уже лежащие в очереди, которую потом удалили: это
  область durable-очередей и мониторинга.

## DEC-039: Resubscribe after the broker cancels a consumer

Status: Accepted (10.12.2026)

Context:
RabbitMQ сам отменяет подписку (basic.cancel от брокера), если очередь удалена или стала
недоступна. Соединение и канал при этом живы, поэтому amqp-connection-manager подписку не
восстанавливает. Первая версия такую отмену не обрабатывала: процесс считал себя
подписанным, readiness оставалась 200, а сообщения этой очереди не обрабатывались до
перезапуска.

Decision:

- amqplib сообщает об отмене брокером вызовом обработчика сообщений с `null`. Consumer
  помечается неподписанным (readiness 503; если подписка не восстановится за 2 минуты,
  сработает `ConsumerUnavailable`), растёт `rabbitmq_errors_total{kind="consumer_cancelled"}`,
  в логе — `Consumer cancelled by the broker, resubscribing`.
- Через 1 с, с удвоением до 30 с, сервис объявляет топологию заново на канале consumer'а
  (удалённая очередь создаётся с прежними аргументами) и подписывается снова. Отмена старой
  подписки, уже заменённой новой, распознаётся по consumer tag и игнорируется. Во время паузы
  (DEC-037) и остановки повторная подписка не выполняется.

Alternatives:

- Закрыть канал и положиться на переоткрытие каналов amqp-connection-manager: восстановление
  идёт через обработку ошибки канала, без задержки — при устойчивой причине канал
  переоткрывался бы непрерывно.
- Завершить процесс: удалённую очередь восстановил бы только новый старт, а HTTP API простаивал
  бы вместе с ним.

Rationale:
Подписка — такое же состояние, как соединение, и должна восстанавливаться сама; объявление
топологии идемпотентно и возвращает удалённую очередь.

Consequences:

- Сообщения, лежавшие в удалённой очереди, удалены вместе с ней: это не восстанавливается.
  Публикации до восстановления очереди завершаются ошибкой (DEC-038), а не теряются.
- Проверено E2E-тестом (удалена `bet.settled.queue` — подписка восстановлена, событие
  обработано) и вручную на Docker Compose (удалена `bet.rollback.queue` — очередь создана
  заново с теми же аргументами, consumer подписан, rollback обработан).

## DEC-040: Event identity: content fingerprint and UUID case

Status: Accepted (10.12.2026)
Дополнено v1.4 (DEC-048): `payload_hash` обязателен (NOT NULL); рядом хранятся `schema_version`, `bet_id`, `bet_version`.

Context:
Inbox (DEC-001) различал события только по `eventId`. Если источник по ошибке повторно
использовал `eventId` для другого события (другая ставка, другая сумма, rollback вместо
settlement), первая версия считала его дубликатом: подтверждала без эффекта и писала `info` —
событие терялось молча. Кроме того, UUID в верхнем регистре проходил валидацию, PostgreSQL
возвращает `uuid` в нижнем регистре, а переходы состояния сравнивают `playerId` ставки
и события как строки: rollback своей же ставки с `playerId` в верхнем регистре получал
`PLAYER_MISMATCH`.

Decision:

- `processed_events.payload_hash CHAR(64)` (миграция
  `20261210120000_processed_events_payload_hash`, `CHECK` на 64 hex-символа) — SHA-256
  бизнес-полей события в каноническом виде: для settlement — тип, версия, `betId`,
  `playerId`, валюта, `stake`, `winAmount`, `settledAt`; для rollback — тип, версия,
  `betId`, `playerId`. Суммы — десятичная строка без незначащих нулей, время — UTC
  с дробной частью без хвостовых нулей. `occurredAt` не входит: это время публикации,
  при повторной отправке того же события оно может измениться.
- Отпечаток вставляется вместе с `eventId`. Если строка не вставлена, транзакция читает
  зарегистрированную: другой тип или другой отпечаток — `EVENT_ID_CONFLICT` (бизнес-конфликт:
  ничего не применяется, DLQ, `warn`), тот же — дубликат, как раньше. У строк, записанных до
  появления колонки, отпечатка нет (`NULL`): их повтор считается дубликатом.
- UUID (`eventId`, `betId`, `playerId`, `messageId` исходного формата, заголовок
  `X-Player-Id`) принимаются в любом регистре и приводятся к нижнему до проверки
  и обработки.

Alternatives:

- Хранить payload целиком и сравнивать: больше места, а сравнение зависит от записи значений
  (`50.00` и `50`).
- Сравнивать только тип события: не находит повторное использование `eventId` для другой
  ставки или другой суммы.
- Отклонять UUID в верхнем регистре: RFC 9562 требует принимать шестнадцатеричные цифры
  в любом регистре.
- Сравнивать идентификаторы без учёта регистра в переходах: нормализация на границе убирает
  различие сразу во всём коде, в SQL и в логах.

Rationale:
Повторно использованный идентификатор — ошибка источника, которую нужно показать, а не
скрыть. Отпечаток хранится в той же строке inbox и читается только при конфликте вставки:
обычная обработка не получает лишнего запроса. Транзакции событий — READ COMMITTED: вставка
того же `eventId` ждёт COMMIT первой транзакции, и следующий за ней `SELECT` видит
зафиксированную строку.

Consequences:

- Повтор того же события, записанного иначе (`50.00` вместо `50`, другой часовой пояс,
  другой `occurredAt`), — дубликат; изменение любого бизнес-поля — `EVENT_ID_CONFLICT`
  в DLQ.
- Отпечаток не защищает события, обработанные до миграции (Known Limitations README).
- Проверено integration-тестами: конфликт по содержимому, rollback с `eventId` settlement,
  rollback другой ставки с тем же `eventId`, то же событие в другой записи — дубликат,
  `NULL` — дубликат, параллельный повтор ждёт незафиксированный оригинал (без сравнения
  отпечатков три теста падают); E2E — конфликт уходит в DLQ, rollback в верхнем регистре
  и его копия в нижнем регистре — дубликат, `X-Player-Id` в верхнем регистре. Вручную на
  Docker Compose: повтор `eventId` с другой суммой — `EVENT_ID_CONFLICT` в DLQ
  и `DLQMessagesDetected` с `error_code="EVENT_ID_CONFLICT"`.

## DEC-041: Returning events from the DLQ

Status: Superseded in part by DEC-068 (v1.4)
Что изменилось: по умолчанию команда — dry-run; возврат — с `--confirm`, `--reason` и `--actor` и записью в `admin_audit_log`; добавлены фильтры `--event-id` и `--bet`, код ошибки берётся из `x-error-code`; запуск берёт из DLQ не больше сообщений, чем было в ней на старте; DLQ читает пользователь RabbitMQ CLI (DEC-067). Перенос свойств AMQP, сброс счётчика повторов и подтверждение после publisher confirm действуют.
Ранее: Accepted (10.12.2026)
Дополнено v1.4 (DEC-049): DLQ две — `bet.settled.dlq` и `bet.rollback.dlq`; команда читает обе.

Context:
DLQ — конечная точка для событий, которые сервис не смог обработать (DEC-007, DEC-024).
Часть причин устраняется без изменения самого события: settlement пришёл позже окна
ожидания rollback (DEC-017), добавлен курс валюты, исправлена ошибка программы. Первая
версия не давала способа вернуть такие события, кроме ручной переопубликации каждого
сообщения через management UI.

Decision:

- Команда `npm run dlq:redrive` (в контейнере — `node dist/scripts/redrive-dlq.js`) читает
  `bet.events.dlq` (`basic.get` с ручным подтверждением) в отдельном канале и определяет
  исходную очередь сообщения по `x-death` — самая свежая запись с причиной `rejected`,
  затем `x-last-death-queue` и `x-first-death-queue`. Событие публикуется в `bet.events`
  с routing key этой очереди (mandatory, publisher confirm), и только после подтверждения
  брокером сообщение подтверждается в DLQ, то есть удаляется из неё.
- В копии сбрасываются `x-retry-attempt` и `x-last-error-code` — событие снова получает все
  попытки, — а `x-redrive-count` увеличивается. Свойства AMQP (`messageId`, `timestamp`,
  `correlationId` и другие) переносятся: событие исходного формата сохраняет свой `eventId`.
- Фильтры `--queue settled|rollback` и `--error-code CODE` (по `x-last-error-code`),
  ограничения `--limit` (100) и `--scan` (10 000), режим `--dry-run`. Сообщения, не
  подошедшие под фильтры, с неизвестной исходной очередью или не возвращённые в dry-run,
  остаются в DLQ: до конца команды они не подтверждаются, поэтому `basic.get` не выдаёт их
  повторно, а в конце возвращаются на место (`nack` с requeue). Отчёт — JSON в stdout,
  по строке на сообщение, без payload.
- Канал — отдельный канал amqplib, а не `ChannelWrapper` amqp-connection-manager: delivery
  tag действителен только в канале, где сообщение получено, а обёртка после переподключения
  подменила бы канал. Если канал закрылся, брокер сам возвращает неподтверждённые сообщения
  в DLQ.

Alternatives:

- Shovel или «Move messages» в management UI: переносят все сообщения в одну очередь,
  хотя DLQ общая для обоих типов событий, не фильтруют по коду ошибки и не сбрасывают
  счётчик повторов — событие с исчерпанными попытками сразу вернулось бы в DLQ.
- Автоматический возврат по расписанию: событие с постоянной ошибкой ходило бы по кругу;
  возвращать имеет смысл после устранения причины, о которой знает оператор.
- Возврат через retry exchange: событие ждало бы TTL без необходимости.

Rationale:
Возврат безопасен благодаря идемпотентности: уже применённое событие станет дубликатом
(DEC-001), а другое событие под тем же `eventId` — конфликтом (DEC-040). Подтверждение в DLQ
только после publisher confirm копии исключает потерю: при сбое между ними событие окажется
и в очереди, и в DLQ, и повторный возврат даст дубликат.

Consequences:

- Событие, отклонённое с первой попытки (постоянная ошибка или конфликт), не имеет
  `x-last-error-code` и под фильтр `--error-code` не попадает (Known Limitations README);
  его можно вернуть фильтром по очереди.
- Пока команда работает, просмотренные сообщения остаются неподтверждёнными; `--scan`
  ограничивает их число.
- Проверено unit-тестами (подтверждение после publisher confirm, сброс заголовков,
  определение исходной очереди, фильтры и ограничения, dry-run, сбой публикации и закрытый
  канал; мутации порядка подтверждения, сброса заголовков, возврата оставленных сообщений
  и разбора `x-death` ловятся),
  E2E (событие с неизвестной валютой: DLQ → курс добавлен → dry-run ничего не меняет →
  возврат → очки начислены; фильтр по коду ошибки на настоящих заголовках `x-death`)
  и вручную на Docker Compose: три события, ушедшие в DLQ при отказе базы до исправления
  DEC-037, возвращены командой и обработаны.

## DEC-042: Least privilege environment

Status: Superseded in part by DEC-061, DEC-067 (v1.4)
Что изменилось: общая роль `tournament_app_access` заменена ролями `tournament_api_access` и `tournament_worker_access`, у пользователя `tournament_app` снят LOGIN (сервис `db-users`); у API, Worker и CLI свои пользователи RabbitMQ, а у паролей RabbitMQ нет значений по умолчанию (DEC-067); `BIND_ADDRESS`, Prometheus без lifecycle API и выключенный в production Swagger действуют.
Ранее: Accepted (10.12.2026)

Context:
Первая версия Docker Compose публиковала порты PostgreSQL, RabbitMQ (AMQP и management),
Prometheus, Alertmanager и Grafana на всех интерфейсах с паролями по умолчанию. Приложение
подключалось к PostgreSQL под суперпользователем — владельцем схемы. Prometheus принимал
HTTP-команды остановки и перезагрузки (`--web.enable-lifecycle`), production-образ отдавал
Swagger и заголовок `X-Powered-By: Express`. Роль postgres_exporter создавал init-скрипт
только при инициализации пустого тома.

Decision:

- Все порты Docker Compose публикуются на `BIND_ADDRESS`, по умолчанию 127.0.0.1, включая
  тестовые 55432, 55672 и 55673. Пароли по умолчанию остаются для локального запуска без
  `.env`, но из сети сервисы недоступны. Открыть их в сеть — сначала сменить пароли в `.env`,
  затем задать `BIND_ADDRESS`.
- Права приложения в PostgreSQL задаёт миграция `20261210150000_application_role`: роль без
  входа `tournament_app_access` получает `SELECT, INSERT, UPDATE` на `bets` и
  `player_scores`, `SELECT, INSERT` на `processed_events` и только `INSERT` на
  `score_ledger`. Пользователь приложения (`APP_DATABASE_USER`, по умолчанию
  `tournament_app`) входит в эту роль, а миграции применяет владелец схемы
  (`POSTGRES_USER`). Журнал и inbox неизменяемы не только в коде, но и в правах: `UPDATE`,
  `DELETE` и `TRUNCATE` отклоняет PostgreSQL.
- Пользователей приложения и postgres_exporter создаёт одноразовый сервис `db-users`
  (`docker/postgres/db-users.sql`) при каждом `docker compose up`, после миграций: роли
  создаются, если их нет, пароли берутся из `.env`. Init-скрипт тома больше не нужен.
- Prometheus запускается без `--web.enable-lifecycle`; перечитать конфигурацию —
  `docker compose kill -s SIGHUP prometheus`.
- `SWAGGER_ENABLED`: при `NODE_ENV=production` Swagger по умолчанию выключен. Локальный
  Docker Compose включает его явно, чтобы работали адреса из README.
- Заголовок `X-Powered-By` отключён.

Alternatives:

- Обязательные пароли без значений по умолчанию (`${VAR:?}`): `docker compose up` без `.env`
  перестал бы работать, а пароль из `.env.example` всё равно был бы общим для всех.
- `ALTER DEFAULT PRIVILEGES`: новая таблица сама получала бы все права, включая `UPDATE`
  и `DELETE` журнала.
- Права в скрипте Docker Compose, а не в миграции: тесты и CI их бы не видели, и таблица без
  прав приложения обнаружилась бы только в живом окружении.

Rationale:
Процесс приложения может только то, что нужно бизнес-операциям. Права живут рядом со схемой:
миграция, которая добавляет таблицу, задаёт и её права, и integration-тест под ролью
приложения проверяет, что прав хватает и что лишних нет.

Consequences:

- Новая таблица или новый вид запроса к таблице требует `GRANT` в миграции.
  `database-privileges.spec.ts` прогоняет под ролью приложения settlement, повтор, rollback,
  конфликт `eventId`, границу итога и рейтинг и проверяет, что изменение и удаление строк
  журнала и inbox, удаление ставок и счетов, `TRUNCATE`, DDL и чтение `_prisma_migrations`
  запрещены.
- `seed --mode database` в контейнере приложения работает под ролью приложения, а `ANALYZE`
  в конце — право владельца таблиц (`MAINTAIN`). Без него PostgreSQL пропускает таблицы
  с WARNING, который клиент не показывает, поэтому seed проверяет привилегию сам
  и предупреждает (README, Seed; проверено вживую: `"analyzed": false`).
- С хоста (вариант 2 README) приложение и миграции работают под владельцем схемы из `.env`:
  так проще применять миграции при разработке.
- Integration- и E2E-тесты подключаются под владельцем тестовой базы: им нужны `TRUNCATE`
  и создание ролей.
- Проверено вживую на Docker Compose — на томе, созданном предыдущей версией, и на чистом:
  приложение подключается как `tournament_app`, postgres_exporter работает (`pg_up = 1`),
  порты слушают только 127.0.0.1, `POST /-/reload` в Prometheus отвечает 403.

## DEC-043: Dependency audit and overrides

Status: Accepted (10.12.2026)
Дополнено v1.4 (DEC-060): overrides — в `pnpm.overrides`, аудит — `pnpm audit`.

Context:
`npm audit` находил 22 уязвимости. Три уровня high — ReDoS в `effect` 3.20.0
(GHSA-7589-6fvf-x4pw): эту версию точно закрепляет `@prisma/config` 7.10.1, и через Prisma CLI
она попадала в образ миграций. Девятнадцать уровня moderate — `glob` и `minimatch` в Jest,
Nest CLI и `test-exclude`, то есть в инструментах разработки. `npm audit fix --force`
предлагал только смену мажорных версий: Prisma 6.12.0 вместо 7.10.1, Jest 30.4.2, Nest CLI 12.
Аудита в CI не было.

Decision:

- `overrides` в `package.json`:
  - `effect` 3.22.6 — последняя версия ветки 3.x (исправление вышло в 3.22.1);
  - `glob` 14.0.9: все три уязвимости glob закрыты только с 14.0.6, ветка 14 сохраняет API
    ветки 13 (в 15 убраны потоковые функции);
  - `minimatch` 11.0.12 для `test-exclude`, который объявляет `^10.2.2`, а уязвимости
    minimatch закрыты только с 11.0.10. Остальные потребители получают 11.0.12 в пределах
    своих диапазонов.
- Job `audit` в CI (DEC-035):
  - `npm audit --omit=dev --omit=optional --audit-level=moderate` — дерево образа приложения,
    те же флаги, что у `npm ci` в стадии `prod-deps` Dockerfile;
  - `npm audit --audit-level=high` — всё дерево, включая Prisma CLI из образа миграций и
    инструменты разработки.

Alternatives:

- `npm audit fix --force`: Prisma 6 вместо 7 (другой мажор с другими клиентом и конфигурацией),
  Jest и Nest CLI других мажорных версий — ради транзитивных пакетов.
- Prisma 8: на момент решения только release candidate.
- Не исправлять уязвимости инструментов разработки: в образ приложения они не попадают, но
  ReDoS в Prisma CLI выполняется в образе миграций.
- Порог moderate для всего дерева: новая уязвимость средней тяжести в инструменте разработки
  останавливала бы любое изменение до выхода исправления.

Rationale:
Override меняет только транзитивную версию: в пределах мажорной ветки (`effect`) или на ветку
с тем же API (`glob` 13 → 14; `test-exclude` вызывает только `minimatch()`, `glob()` и
`glob.sync()`). Поведение проверено сравнением до и после: `dist` после `npm run build`
совпадает побайтно (164 файла), сгенерированный Prisma Client совпадает, покрытие unit-тестов
совпадает по каждому файлу (Jest и `test-exclude` находят те же файлы), ESLint и typecheck
проходят, Prisma CLI в образе миграций применяет миграции.

Consequences:

- `npm audit` — 0 уязвимостей любого уровня на 10.12.2026.
- Override действует на всё дерево. При обновлении Prisma, Jest, Nest CLI или `test-exclude`
  его нужно пересмотреть и убрать, когда зависимость сама потребует исправленную версию.
- Уязвимость уровня moderate в инструментах разработки CI не останавливает, но печатается в
  отчёте шага `npm audit --audit-level=high`.

---

## Часть 4. Решения v1.4

Техническая документация v1.4 утвердила P0-решения (§20, §27.3, §34) и добавила IAM (§23),
порядок событий (§27.5), снимки курсов (§28), retry-топологию (§29), правила рейтинга (§30),
границы безопасности (§31) и сверку (§32). Решения ниже реализуют их; записи частей 1–3, которые
им противоречат, помечены `Superseded`, а не удалены.

## DEC-044: Net winAmount

Status: Accepted (P0 §34: «Семантика выигрыша», «Проигравшая ставка»)

Context:
Замечание ревьюера: DEC-012 оставлял `winAmount` неопределённым («как передал источник»).
v1.4 утвердила: `winAmount` — чистый выигрыш (net winnings) без возвращённой ставки (§1, §5.1).

Decision:
`score = winAmount × rateToUsd`, однократное округление `ROUND_HALF_UP` до 6 знаков (DEC-015).
`ScoringService` не вычитает `stake`: он хранится в `bets` для аудита. Пример: ставка
`stake = "50.00"` EUR, общая выплата `120.50` → Producer отправляет `winAmount = "70.50"` →
70.50 × 1.08 = `76.140000` очка. Проигрыш — `winAmount = "0"` → 0 очков (ставка рассчитана,
`CREDIT` на 0). `stake > 0` (DTO и `CHECK chk_bets_stake_positive`), `winAmount >= 0`;
отрицательное значение — `VALIDATION_FAILED`.

Alternatives:

- `winAmount − stake`: двойной вычет при утверждённой семантике net.
- Gross payout в контракте с вычетом в сервисе: противоречит §34.

Rationale:
Утверждённое P0-решение; вычет на стороне сервиса дал бы двойное списание ставки.

Consequences:
Producer отвечает за то, что `winAmount` уже без ставки; сервис эту семантику проверить не
может. Примеры README и тесты используют net-значения.

## DEC-045: All registered players are ranked

Status: Accepted (P0 §34: «Scope leaderboard», «Нулевые игроки»; §30)

Context:
P0 замечания ревьюера: игрок без settlement не имел строки `player_scores` и не попадал в
рейтинг (DEC-018). v1.4: глобальный рейтинг всех зарегистрированных `PLAYER`, включая нулевых.

Decision:

- Регистрация `PLAYER` создаёт `users` и `player_scores (total_score = 0.000000)` в одной
  транзакции; ошибка любой вставки откатывает регистрацию. `ADMIN` строки не получает и в
  рейтинг не входит (`currentPlayer: null`).
- Строка не удаляется при обнулении после rollback. `tournamentId` не вводится: рейтинг один.
- Ранг — уникальная позиция `ORDER BY total_score DESC, player_id ASC` (DEC-008), не `RANK()`.
- Нет строки у `PLAYER` — нарушение инварианта: `500 DATA_INTEGRITY_ERROR`, данные не
  «чинятся» на read path.

Alternatives:

- Создавать строку первым settlement (DEC-018): игрок без ставок не видит своей позиции.
- Считать рейтинг `LEFT JOIN users`: каждый запрос рейтинга читает и `users`.

Rationale:
Строка счёта существует ровно столько, сколько игрок, и запросы рейтинга не меняются.

Consequences:
`currentPlayer` у `PLAYER` всегда есть, в том числе `"0.000000"`. Атомарность регистрации
проверяется integration-тестом.

## DEC-046: Currency rate snapshots selected by settledAt

Status: Superseded in part by DEC-069, DEC-070 (v1.4)
Что изменилось: версия, которая начала бы действовать не позже уже рассчитанной ставки, не регистрируется (раньше — предупреждение в логе), а сверка проверяет курс каждой рассчитанной ставки (DEC-069); поддержку валюты решает snapshot на `settledAt`, а не текущая конфигурация Worker, и валюты нет в этом snapshot — `UNSUPPORTED_CURRENCY` вместо `RATE_SNAPSHOT_NOT_FOUND` (DEC-070); остальное — как здесь.
Ранее: Accepted (P0 §34: «Момент выбора курса»; §28)

Context:
DEC-006 применял текущий курс процесса: отложенное или задержанное событие получало курс,
действующий на момент обработки, и два Worker с разной конфигурацией могли посчитать одно
событие по-разному.

Decision:

- Таблица `currency_rate_snapshots (rate_config_version, currency, rate_to_usd, effective_from)`,
  `UNIQUE (rate_config_version, currency)`, `CHECK`: курс > 0, USD = 1. Строки только
  добавляются: у роли Worker на таблицу только `SELECT` и `INSERT` (DEC-061).
- Версия `rate_config_version` — SHA-256 (64 hex-символа) канонической записи набора: валюты по
  алфавиту `CODE:курс` через запятую, `@` и `effective_from` в ISO 8601 UTC, например
  `BTC:95000,EUR:1.08,THB:0.031,USD:1@2026-01-01T00:00:00.000Z`. Порядок валют в
  `CURRENCY_RATES_USD` и запись курса на версию не влияют.
- Worker при старте регистрирует набор из `CURRENCY_RATES_USD` и
  `CURRENCY_RATES_EFFECTIVE_FROM` одной транзакцией под `pg_advisory_xact_lock` (до 5 попыток при
  временных ошибках БД). Версия уже есть — её строки сверяются с конфигурацией, расхождение
  останавливает старт. Новая версия принимается, только если её `effective_from` строго позже
  последней зарегистрированной; иначе Worker не стартует (`CURRENCY_RATES_EFFECTIVE_FROM must be
later than the latest registered snapshot…`). Новая версия, которая начинает действовать раньше
  `settledAt` уже рассчитанных ставок, принимается с предупреждением в логе: эти ставки сохраняют
  свои курсы.
- Settlement выбирает снимок с наибольшим `effective_from <= settledAt` (граница включительно) и
  курс валюты из той же версии — из истории в БД, а не из конфигурации обрабатывающего Worker.
  Нет версии или валюты в ней — `RATE_SNAPSHOT_NOT_FOUND` (PERMANENT, DLQ), подстановки нет. В
  `bets` сохраняются `exchange_rate_usd` и `rate_config_version`.
- Rollback списывает сохранённое `score_awarded`, курс не выбирается заново.
- Наблюдаемость: при старте — info-лог с версией, `effective_from`, валютами, признаком создания и
  предыдущей версией; метрика `currency_rate_config_info{version="<sha256>"}` = 1.

Alternatives:

- Текущий курс (DEC-006): результат зависит от длины очереди.
- Внешний сервис курсов: §17 и DEC-011.
- Курс в событии: контракт его не содержит.
- Изменяемая таблица курсов: пересчёт истории задним числом и разные результаты для одного
  события.

Rationale:
Утверждённое P0-решение; расчёт воспроизводим по `rate_config_version` ставки, а одинаковые по
смыслу конфигурации разных Worker дают одну версию.

Consequences:
Изменить курс — задать новые `CURRENCY_RATES_USD` (для новой валюты — и `CURRENCY_SCALES`) и
более поздний `CURRENCY_RATES_EFFECTIVE_FROM` с явным `Z` или смещением, затем перезапустить
Worker; старые версии остаются, события с `settledAt` до нового момента считаются по старым
курсам (README, раздел 4). Исправить курс задним числом нельзя. `occurredAt` для выбора курса не
используется; отдельного `calculatedAt` контракт не содержит.

## DEC-047: Producer order guarantee and strict betVersion

Status: Accepted (P0 §34: «Порядок событий»; §27.2, §27.5)

Context:
DEC-009 допускал любой порядок и применял событие с пропуском версии, записывая предупреждение.
v1.4: Producer гарантирует публикацию событий одной ставки по порядку, но redelivery и retry
меняют фактический порядок обработки, поэтому версия проверяется в Consumer.

Decision:
Под блокировкой строки ставки (`SELECT … FOR UPDATE`) событие применяется, только если
`betVersion = current + 1` (новая ставка: `current = 0`, settlement — версия 1, rollback — 2):

| Ситуация                               | Код                        | Категория         | Действие                   |
| -------------------------------------- | -------------------------- | ----------------- | -------------------------- |
| `betVersion > current + 1`             | `BET_VERSION_GAP`          | RETRYABLE         | delayed retry, затем DLQ   |
| Rollback, ставки ещё нет               | `BET_NOT_FOUND`            | RETRYABLE         | delayed retry, затем DLQ   |
| `betVersion < current`                 | `STALE_BET_VERSION`        | BUSINESS_CONFLICT | DLQ, состояние не меняется |
| `betVersion = current`, другое событие | `BET_VERSION_CONFLICT`     | BUSINESS_CONFLICT | DLQ, состояние не меняется |
| Версия следующая, переход недопустим   | `INVALID_STATE_TRANSITION` | BUSINESS_CONFLICT | DLQ                        |
| Тот же `eventId` и payload             | —                          | дубликат          | ACK без эффекта (DEC-001)  |

Ошибка откатывает транзакцию целиком, включая регистрацию `eventId`: повтор после retry не
считается дубликатом. Повторный settlement, частичный rollback и повторное открытие ставки
не поддерживаются (§27.2).

Alternatives:

- Применять с пропуском и предупреждением (DEC-009): нарушает утверждённую последовательность.
- Parking-таблица ожидающих событий: ещё одно состояние и процедура; delayed retry достаточно
  для MVP.
- Только порядок очереди без версий: retry и redelivery всё равно меняют порядок.

Rationale:
Версия под блокировкой — единственная проверка, не зависящая от порядка доставки.

Consequences:
Окно ожидания предыдущей версии — сумма `RABBITMQ_RETRY_DELAYS_MS` (по умолчанию
5 с + 30 с + 2 мин, около 2 мин 35 с); дольше — DLQ, возврат командой `pnpm dlq:redrive`
(DEC-041). Это известное ограничение, его допускают §9 и §27.5. Окно настраивается: на каждую
задержку создаётся своя TTL-очередь, `5000,30000,120000,600000,1800000` даёт около 42 мин. План
для production — хранилище ожидающих событий (parking): событие с пропущенной версией
сохраняется и запускается автоматически после применения предыдущей; не реализовано.

## DEC-048: Event identity and versions

Status: Accepted (P0 §34: «Идентификатор события», «Версии»; §5, §26.7, §27.1)

Context:
DEC-016 использовал одно поле `eventVersion` и для порядка ставки, и как версию формата, а в
исходном формате выводил версию по типу события. v1.4 разделяет назначения полей.

Decision:

- `eventId` (UUID) — ключ inbox; в исходном формате — AMQP `messageId`. `betId` никогда не
  идентификатор события.
- `schemaVersion` — версия JSON-контракта, поддерживается `1`; другая —
  `UNSUPPORTED_SCHEMA_VERSION` (PERMANENT, DLQ). В исходном формате отсутствует
  (`processed_events.schema_version = NULL`).
- `betVersion` — sequence ставки (DEC-047). В исходном формате — AMQP-заголовок
  `x-bet-version`.
- `eventType` сверяется с routing key сообщения (`EVENT_TYPE_MISMATCH`): очередь у обоих типов
  общая (DEC-049).
- Inbox `processed_events` хранит `event_id`, `event_type`, `payload_hash` (SHA-256
  канонического бизнес-payload, NOT NULL), `schema_version`, `bet_id`, `bet_version` и
  пишется только в успешной бизнес-транзакции. Повтор `eventId` с тем же отпечатком — дубликат
  (ACK), с другим — `EVENT_ID_CONFLICT` (integrity error, DLQ).

Alternatives:

- Одно поле версии (DEC-016): изменение формата сдвигало бы sequence ставки.
- Выводить `betVersion` по типу события: ломается при корректировках с версией выше 2.

Rationale:
Каждое поле отвечает за одно: идентичность события, совместимость формата, порядок ставки.

Consequences:
Исходный формат обрабатывается только с `messageId` и `x-bet-version`; без них —
`VALIDATION_FAILED`. Новая версия формата требует обработчика `schemaVersion = 2` до выпуска
Producer'а.

## DEC-049: RabbitMQ topology: ordered queue, delayed retry, typed DLQs

Status: Accepted (§29.1, §29.3, §29.5, §27.5)
Дополнено (замечание проверяющего): последовательная обработка защищена в двух местах. `RABBITMQ_PREFETCH` принимает только 1 (Joi, иначе процесс не стартует), а consumer выполняет сообщения подписки строго по одному в порядке доставки (цепочка `registration.serial` в `rabbitmq.service.ts`), даже если брокер передал больше одного неподтверждённого сообщения — например, при повторной доставке после переподключения.
Дополнено (замечание проверки): E2E-тест `event-ordering.e2e-spec.ts` отправляет 300 пар settlement → rollback подряд и проверяет, что ни один rollback не ушёл в повтор. Без цепочки при `RABBITMQ_PREFETCH=10` в повтор уходят 296 из 300 rollback, как в замечании (тест падает); с цепочкой при prefetch 10 и с prefetch 1 без цепочки повторов нет.

Context:
Две очереди по типам (DEC-007) позволяли обработать rollback раньше settlement той же ставки,
prefetch 10 и два consumer'а обрабатывали события параллельно, а одна задержка с
`RABBITMQ_MAX_RETRIES` не соответствовала §29.1.

Decision:

```text
bet.events (topic) ── bet.settled, bet.rollback ─▶ bet.events.queue
                      (x-single-active-consumer, prefetch 1, DLX bet.dlx)
bet.retry (direct) ── retry.5s / retry.30s / retry.2m ─▶ bet.retry.<delay>.queue
                      (TTL, DLX bet.events, исходный ключ — заголовок CC)
bet.dlx (direct) ── failed.settled ─▶ bet.settled.dlq
                 └─ failed.rollback ─▶ bet.rollback.dlq
```

- Задержки — `RABBITMQ_RETRY_DELAYS_MS` (по умолчанию `5000,30000,120000`); их число — лимит
  повторов. Номер попытки — заголовок `x-retry-attempt`; после последней задержки — DLQ.
- Копия в DLQ публикуется явно (mandatory, publisher confirm) с заголовками `x-error-code`,
  `x-error-category` (`RETRYABLE` | `PERMANENT` | `BUSINESS_CONFLICT`), `x-retry-attempt`,
  `x-failed-at`, `x-original-routing-key`, `x-event-id`; только потом оригинал подтверждается.
  DLX очереди — резервный путь, если явная публикация не удалась.
- Бесконечного `nack(requeue=true)` нет; возврат в очередь — только вместе с паузой consumers
  (DEC-037).
- MVP обрабатывает события последовательно: один активный consumer, одно сообщение в работе.

Alternatives:

- Очереди по типам (DEC-007): нарушают порядок событий одной ставки.
- Delayed-message plugin: не входит в стандартную поставку RabbitMQ.
- Параллельные consumers без партиционирования: гонки за порядок ставки.

Rationale:
Одна очередь сохраняет порядок Producer'а; TTL-очереди с фиксированной задержкой истекают по
FIFO; DLQ по типу упрощает разбор.

Consequences:
Пропускная способность ограничена одним сообщением в работе. Масштабирование: партиции по
`betId` (consistent hash exchange, по consumer'у на партицию) — события одной ставки
остаются в одной партиции. Задержки — в имени очереди (`bet.retry.5s.queue`): смена задержки
создаёт новую очередь, а не конфликт аргументов существующей.

## DEC-050: Unknown player is rejected

Status: Accepted (§23.4, §27.3)

Context:
С таблицей `users` (DEC-052) событие может сослаться на несуществующего игрока. §27.3:
неизвестный `playerId` автоматически не создаётся.

Decision:
Settlement проверяет, что `playerId` — существующий пользователь с ролью `PLAYER`. Иначе —
`PLAYER_NOT_FOUND` (PERMANENT, DLQ без повторов); пользователь не создаётся. `playerId`
администратора — тоже `PLAYER_NOT_FOUND`: `ADMIN` не игрок. Rollback проверяет `playerId`
против ставки (`PLAYER_MISMATCH`).

Alternatives:

- Создавать пользователя из события: игрок без учётных данных и email.
- Retry в ожидании регистрации: регистрация — не следствие события, ожидание бессмысленно.

Rationale:
Владельца ставки определяет IAM, а не payload события.

Consequences:
Регистрация игрока должна предшествовать его событиям. Ошибочные события видны в
`bet.settled.dlq` с `x-error-code: PLAYER_NOT_FOUND` и возвращаются `pnpm dlq:redrive`.

## DEC-051: Blocked players stay in processing and ranking

Status: Accepted (допущение: политика не утверждена — §27.3, §30.1, §34)

Context:
Блокировка (`users.status = BLOCKED`) есть в IAM, но правило её влияния на начисления и
рейтинг не утверждено; §30.1 запрещает молча менять scope рейтинга.

Decision:
События игрока со статусом `BLOCKED` обрабатываются как обычно; его строка остаётся в
рейтинге. Блокировка действует только на IAM: вход, refresh и сессии (DEC-053).

Alternatives:

- Исключать из рейтинга: меняет утверждённый scope без требования.
- Отклонять события: теряются начисления по ставкам, рассчитанным до блокировки.

Rationale:
Без утверждённого правила статус не должен менять бизнес-данные.

Consequences:
Исключение заблокированных — отдельное изменение запросов рейтинга и тестов после решения
владельца требований.

## DEC-052: IAM inside the modular monolith, identity from JWT

Status: Accepted (§23.17, п. 1, 2, 6)
Дополнено (DEC-076): исходный вызов рейтинга одним `X-Player-Id` без токена работает только в явно включённом тестовом режиме `LEADERBOARD_PLAYER_HEADER_TEST_MODE`; при `NODE_ENV=production` он запрещён.

Context:
Замечание ревьюера: `X-Player-Id` — не аутентификация; любой клиент запрашивал позицию любого
игрока, а таблицы пользователей не было (DEC-010, DEC-026).

Decision:

- Модули `auth` и `users` — часть того же NestJS-монолита, не отдельный сервис.
- Таблицы `users` (роль `PLAYER` | `ADMIN`, статус `ACTIVE` | `BLOCKED`, email нормализован
  `CHECK`), `auth_sessions`, `refresh_tokens`. `bets.player_id`, `score_ledger.player_id`,
  `player_scores.player_id` — FK на `users.id` (`ON DELETE RESTRICT`).
- Identity пользовательских endpoints — проверенный JWT `sub`. `GET /api/v1/leaderboard`
  требует Bearer-токен; `currentPlayer` берётся из `sub`. `X-Player-Id` необязателен
  (`LEADERBOARD_REQUIRE_PLAYER_HEADER=true` делает его обязательным для совместимости с
  исходным контрактом); если передан — должен совпадать с `sub`, иначе
  `403 PLAYER_ID_MISMATCH`.

Alternatives:

- Отдельный auth-сервис: избыточен для задания (§23.1).
- Доверять `X-Player-Id`: подменяемый идентификатор.

Rationale:
Identity подтверждается подписью токена, а не заголовком клиента.

Consequences:
Формат ответа рейтинга прежний (`{top, currentPlayer}`); клиенту нужен access token.
Физическое удаление пользователя со ставками запрещено FK.

## DEC-053: Access and refresh tokens

Status: Superseded in part by DEC-065 (v1.4)
Что изменилось: access token содержит `sid` и на каждом запросе сверяется с сессией и пользователем в БД, поэтому logout, блокировка и смена роли действуют сразу, а не после `exp`; refresh, cookie и CSRF — как здесь.
Ранее: Accepted (§23.17, п. 3, 4; §23.6–23.8, §23.12)
Дополнено (DEC-072): `register` и `login` тоже защищены от CSRF — тело принимается только в JSON (HTML-форма — `415`), `Origin` не из `CORS_ORIGINS` — `403 CSRF_REJECTED`.

Context:
Нужны короткоживущий токен доступа, отзываемые сессии и защита от кражи refresh token.

Decision:

- Access — JWT HS256 (`JWT_ACCESS_TTL_SECONDS`, 900 с), claims `sub`, `iss`, `aud`, `iat`,
  `exp`, `jti`, `role`; проверка подписи строго с разрешённым алгоритмом, `iss`, `aud`, `exp`,
  `iat`, `sub` (UUID), роли и `jti`. Подпись и проверка — пакет `jsonwebtoken`: `@nestjs/jwt` 12
  распространяется только как ESM и не загружается в Jest. Секрет `JWT_SECRET` (не короче 32
  символов) обязателен для API, значения по умолчанию нет.
- Refresh — opaque-токен из 32 случайных байт (base64url); в БД только SHA-256
  (`refresh_tokens.token_hash`, `CHECK` на 64 hex). Каждый refresh — rotation под
  `SELECT … FOR UPDATE` с тем же `family_id` и `replaced_by_id`; предъявление использованного
  токена отзывает всю family и сессию (reuse detection).
- Refresh передаётся только в cookie `HttpOnly`, `Secure` (`AUTH_COOKIE_SECURE`), `SameSite`
  (`AUTH_COOKIE_SAME_SITE`) с `Path=/api/v1/auth`, в JSON не дублируется. Cookie-эндпоинты
  требуют заголовок `X-CSRF-Protection: 1`, переданный `Origin` сверяется с `CORS_ORIGINS`.
- `logout` отзывает текущую сессию, `logout-all` — все сессии пользователя; блокировка
  отзывает сессии; заблокированный пользователь не обновляет токены.

Alternatives:

- RS256/EdDSA с `kid`: предпочтительнее в production, для задания достаточно HS256 (§23.6).
- Refresh-JWT: его нельзя отозвать без хранения состояния.
- Refresh в `localStorage`: доступен XSS.

Rationale:
Состояние сессии в БД позволяет отзыв и обнаружение повторного использования.

Consequences:
Выданный access token действует до `exp` даже после блокировки или logout (нет denylist,
§23.12); действия администратора (блокировка, публикация dev-tools) перепроверяют его по базе.
Два одновременных refresh с одним токеном — reuse: отзываются family и сессия. Ротация ключей
подписи требует перевыпуска токенов.

## DEC-054: Passwords, login protection and administrators

Status: Superseded in part by DEC-066, DEC-071 (v1.4)
Что изменилось: счётчики throttler и блокировки входа хранятся в PostgreSQL и общие для всех экземпляров API (не в памяти процесса); доверенные прокси задаёт `TRUST_PROXY` (DEC-066); блокировка входа считается по паре «email + IP клиента», а не по email (DEC-071).
Ранее: Accepted (§23.17, п. 5; §23.9, §23.11)

Context:
Пароли, перебор входа и назначение администратора.

Decision:

- Argon2id (`@node-rs/argon2`, m=19456, t=2, p=1); пароль и хеш не логируются и не
  возвращаются в API. Ошибка входа нейтральная: `Invalid email or password`.
- Rate limit `register`, `login`, `refresh` по IP (`@nestjs/throttler`:
  `AUTH_RATE_LIMIT_MAX_ATTEMPTS` за `AUTH_RATE_LIMIT_TTL_SECONDS`), dev-tools — 60 запросов в
  минуту → `429`. Временная блокировка входа после `AUTH_LOGIN_MAX_FAILURES` неудач на
  `AUTH_LOGIN_LOCKOUT_SECONDS`.
- Публичная регистрация создаёт только `PLAYER`. `ADMIN` создаётся CLI `pnpm create-admin`
  (без строки рейтинга). Блокировка — `POST /api/v1/admin/users/:id/block|unblock` с `reason`,
  только `ADMIN`, с записью в `admin_audit_log`.
- `helmet`, лимит тела `HTTP_BODY_LIMIT`, CORS allowlist `CORS_ORIGINS` без `*`.

Alternatives:

- bcrypt: §23.9 требует Argon2id.
- Общий storage лимитов (Redis): ещё одна система для одного процесса API.
- Роль `ADMIN` в регистрации: повышение привилегий.

Rationale:
Стандартные средства NestJS и минимум инфраструктуры.

Consequences:
Счётчики throttler живут в памяти процесса: при нескольких репликах API лимит действует на
каждую отдельно; для production нужен общий storage. За обратным прокси нужен `trust proxy`
Express (настройки нет), иначе все клиенты делят лимит одного адреса.

## DEC-055: Broker trust boundary and IAM scope

Status: Accepted (§23.17, п. 7, 8)
Дополнено v1.4 (DEC-067): у API, Worker и CLI свои пользователи брокера с минимальными правами; routing key при публикации в `bet.events` не ограничен (topic permissions не заданы), тип события сверяет consumer.

Context:
Нужно определить, как пользовательская identity связана с событиями и что из IAM не делается.

Decision:

- JWT пользователя в сообщения RabbitMQ не передаётся. Producer и Worker аутентифицируются
  учётными данными брокера; Worker валидирует каждое сообщение и сверяет `playerId` с `users`
  (DEC-050).
- Не реализуются: OAuth/SSO, 2FA, подтверждение email (`email_verified_at` не заполняется),
  восстановление пароля, отдельный UI сессий, permissions сверх `PLAYER`/`ADMIN`.

Alternatives:

- Передавать JWT в событии: событие — сервисный контракт, а не запрос пользователя.

Rationale:
Границы §23.15; архитектура позволяет добавить их без изменения scoring.

Consequences:
Учётные данные брокера — граница доверия событий; публикация тестовых событий из API идёт
через backend Producer (DEC-058).

## DEC-056: Decimal policy and currency scale

Status: Accepted (§25.12)
Дополнено (DEC-070): сумма в валюте, которой нет в текущей конфигурации (событие отложено до её удаления), ограничена 8 знаками — точностью хранения `NUMERIC(20,8)`.

Context:
Замечание ревьюера и §25: правила точности должны быть явными. Формат `NUMERIC(20,8)` не
означает, что любая валюта разрешает 8 знаков (§26.3).

Decision:

1. JavaScript `number` не используется для денег, курсов и очков (ESLint запрещает
   `parseFloat`, `Math.round`).
2. Хранение — PostgreSQL `NUMERIC`: суммы `(20,8)`, курсы `(20,10)`, очки `(20,6)`.
3. Арифметика — decimal.js (`PreciseDecimal`, 64 значащие цифры) (DEC-005).
4. В JSON событий и API decimal-значения — строки; JSON-число отклоняется.
5. Округление одно: `ROUND_HALF_UP` до 6 знаков в `ScoringService` (DEC-015). Scale входной
   суммы — по валюте (`CURRENCY_SCALES`, например `USD:2,EUR:2,THB:2,BTC:8`); лишние знаки —
   отказ с кодом `DECIMAL_SCALE_EXCEEDED` (PERMANENT, DLQ; в HTTP — `reason` поля), без
   молчаливого округления.
6. BigInt для scoring не используется.

Alternatives:

- Округлять лишние знаки: искажает сумму источника.
- Единый scale для всех валют: принимал бы `0.001 USD`.

Rationale:
Явные правила на каждой границе: транспорт, арифметика, хранение.

Consequences:
Валюта без scale в `CURRENCY_SCALES` не проходит проверку конфигурации. Точность очков и
правило округления §34 оставляет неподтверждёнными — допущения DEC-014 и DEC-015.

## DEC-057: Unified API error format

Status: Accepted (§26.5)

Context:
DEC-026 отдавал `{statusCode, error, message, requestId}` без машинного кода и деталей полей.

Decision:
Все ошибки API — `{statusCode, code, message, details: [{field, reason}], requestId}`:
`400` валидация, `401` аутентификация, `403` права и `PLAYER_ID_MISMATCH`, `404`, `409`
конфликт, `413` размер тела, `422` семантически недопустимое значение, `429` rate limit,
`500` без внутренних деталей, `503` недоступна зависимость. ValidationPipe — `whitelist`,
`forbidNonWhitelisted`, без неявного приведения сумм. Stack trace, SQL, строки подключения и
claims JWT в ответ не попадают.

Alternatives:

- RFC 9457 `application/problem+json`: §26.5 задаёт свой формат.
- Формат Nest по умолчанию: без кода и `requestId`.

Rationale:
Клиент ветвится по `code`, оператор находит запрос по `requestId` (`X-Request-Id`).

Consequences:
Коды ошибок API — стабильный контракт; изменение кода — изменение API.

## DEC-058: Dev-tools and truthful event lifecycle

Status: Accepted (§24.4, §24.5, §24.11 п. 2, 4, 5, 6; §29.2, §31.2)

Context:
Нужна защищённая возможность публиковать тестовые события и видеть их судьбу без прямого
доступа к RabbitMQ и PostgreSQL. Publisher confirm не означает обработку (§29.2).

Decision:

- Один backend: dev-tools — модуль того же API, `/api/v1/dev-tools/*`, только `ADMIN`,
  включается `DEV_TOOLS_ENABLED` (по умолчанию выключен при `NODE_ENV=production`), rate limit,
  batch не больше `DEV_TOOLS_BATCH_MAX`.
- Публикация — `POST …/events/settled|rollback|batch` через тот же `BetEventProducer`, что и CLI.
  Ответ — статус публикации (`PUBLISH_ACCEPTED` | `PUBLISH_FAILED` | `UNROUTABLE`), а не
  обработки.
- Обработку Worker пишет в `event_diagnostics` (`PROCESSING_SUCCEEDED`, `PROCESSING_FAILED`,
  `DUPLICATE`, `RETRY_SCHEDULED`, `DEAD_LETTERED`), хранение — `EVENT_DIAGNOSTICS_RETENTION_HOURS`.
  `GET …/events/:eventId` объединяет диагностику, `processed_events` и записи журнала.
- Чтение: `GET …/events`, `…/bets`, `…/players/:playerId/ledger`, `…/users`. Нет SQL-редактора,
  нет изменения `player_scores`; каждое действие пишет `admin_audit_log` (actor, action,
  target, reason, requestId, time). Ответы не содержат паролей, хешей и токенов.

Alternatives:

- Публикация из браузера прямо в RabbitMQ: credentials в браузере (§31.1).
- Статус обработки по ACK: ACK не виден клиенту и не равен бизнес-результату.

Rationale:
Источник истины — `score_ledger`/`player_scores`; диагностика лишь показывает путь события.

Consequences:
Диагностика ограничена retention; потеря записей диагностики не влияет на очки. Live logs,
SSE и queue explorer не реализованы.

## DEC-059: Frontends are not implemented

Status: Accepted (решение пользователя; §24, §24.11 п. 1, 3, 7)

Context:
v1.4 описывает User Frontend (5173) и Developer Console (5174). Пользователь решил в этой
поставке их не делать.

Decision:
`apps/user-frontend`, `apps/developer-console` и `packages/shared-types`, `api-client`,
`shared-config` не создаются. Backend готов к ним: auth, leaderboard, dev-tools, CORS для
5173/5174, cookie-refresh с CSRF-заголовком. Сценарии проверяются curl, Swagger и CLI
(README, разделы 18–20).

Alternatives:

- Минимальные заглушки UI: видимость полноты без функциональности.

Rationale:
Явное решение пользователя; без UI backend-контракт полностью проверяем.

Consequences:
`pnpm dev` запускает только API и Worker. Добавление фронтендов не требует изменений
backend, кроме сверки CORS и портов.

## DEC-060: pnpm monorepo with separate API and Worker processes

Status: Accepted (§4, §14)

Context:
Один процесс совмещал HTTP API и consumers; §4 требует monorepo, где API и Worker — разные
runtime-процессы одной кодовой базы.

Decision:

- pnpm workspace (`pnpm-workspace.yaml`, `.npmrc` `node-linker=hoisted`). `apps/api` — весь
  backend-код и процесс API (без consumers); `apps/worker` — процесс consumers (`main.ts`,
  `worker.module.ts`), импортирует модули из `apps/api/src`. `prisma/`, `test/`, `scripts/`,
  `infrastructure/` — в корне.
- Порты: API 3000 (метрики 9464), Worker — health 3002 и метрики 9465 (внутренние).
- Команды: `pnpm install`, `pnpm db:migrate`, `pnpm dev` (API + Worker через `concurrently`,
  нужен корневой `.env`), `pnpm build` (`pnpm -r build`), `pnpm start:api`, `pnpm start:worker`,
  `pnpm lint`, `pnpm typecheck`, `pnpm test:*`. Артефакты: `apps/api/dist/apps/api/src/main.js`,
  `apps/worker/dist/apps/worker/src/main.js`, CLI — `apps/api/dist/scripts/<имя>.js`.

Alternatives:

- Отдельные пакеты `bets`/`scoring`/`events`: дробит модульный монолит без пользы.
- Один процесс: API и обработка событий падают и масштабируются вместе.

Rationale:
Отказ или нагрузка consumers не влияет на API; бизнес-модули остаются общими.

Consequences:
Оба процесса валидируют конфигурацию при старте (`JWT_SECRET` обязателен только API).
Hoisted-установка нужна Prisma Client и Jest, которые ищут пакеты от корня. pnpm 10 передаёт
`--` в скрипт буквально; `parseCliArgs` отбрасывает ведущий `--`, поэтому
`pnpm reconcile --rebuild …` и `pnpm reconcile -- --rebuild …` равнозначны. Документация
использует форму без `--`.

## DEC-061: Separate database roles for API and Worker

Status: Superseded in part by DEC-067, DEC-074 (v1.4)
Что изменилось: в RabbitMQ у API, Worker и CLI тоже свои пользователи с минимальными правами (DEC-067); фраза Consequences «RabbitMQ — один пользователь на оба процесса» больше не верна. У API к `player_scores` — `SELECT` и `INSERT` только колонки `player_id`, а не `INSERT` всей строки (DEC-074). Остальные роли PostgreSQL действуют.
Ранее: Accepted (§31.1, §31.4)

Context:
DEC-042 давал одну роль приложения. API и Worker делают разное: API — IAM и чтение,
Worker — scoring.

Decision:
Миграция v1.4 создаёт роли без входа `tournament_api_access` и `tournament_worker_access`;
пользователи `tournament_api` и `tournament_worker` входят в них. Миграции применяет владелец
схемы. У runtime-ролей нет DDL. API: `users`, `auth_sessions`, `refresh_tokens` — SELECT,
INSERT, UPDATE; `player_scores` — SELECT, INSERT; scoring-таблицы и снимки — SELECT;
`event_diagnostics`, `admin_audit_log` — SELECT, INSERT; `rate_limit_counters`,
`login_attempts` — SELECT, INSERT, UPDATE, DELETE без TRUNCATE (DEC-066), у Worker к ним доступа
нет. Worker: `bets`, `player_scores` —
SELECT, INSERT, UPDATE; `score_ledger`, `processed_events`, `currency_rate_snapshots`,
`admin_audit_log` — только SELECT, INSERT; `event_diagnostics` — DELETE только для retention.

Alternatives:

- Одна роль (DEC-042): компрометация API давала бы запись в журнал.

Rationale:
Минимальные права каждого процесса; журнал, inbox, снимки и аудит неизменяемы в правах.

Consequences:
Новая таблица или запрос требует `GRANT` нужной роли в миграции. С хоста (`pnpm dev`)
процессы работают под пользователем из `DATABASE_URL` `.env`. В Docker Compose пользователей
создаёт сервис `db-users` (`infrastructure/docker/postgres/db-users.sql`) при каждом `up`,
пароли — из `.env`; одинаковые пользователи API и Worker останавливают запуск. RabbitMQ — один
пользователь на оба процесса (README, раздел 16).

## DEC-062: Reconciliation and score projection rebuild

Status: Accepted (§32)
Дополнено (DEC-069): отчёт проверяет и курс ставок (`rateIssues`) — совпадает ли он со snapshot, действовавшим на `settled_at`.

Context:
`player_scores` — проекция `score_ledger`; нужна проверка согласованности и безопасное
восстановление.

Decision:
`pnpm reconcile` по умолчанию — dry-run: сравнивает сумму `CREDIT − DEBIT` журнала с
`player_scores.total_score` (игроки без записей — 0) и ставки `SETTLED`/`ROLLED_BACK` с
ожидаемыми записями журнала; печатает JSON-отчёт и ничего не меняет, код выхода 2 — найдены
расхождения. Rebuild — только с `--rebuild --confirm --reason "<текст>" --actor <кто>
--backup <файл backup>` (необязательно `--player <uuid>`, можно несколько): advisory lock и
блокировка `player_scores` от параллельных начислений, пересчёт агрегата из журнала в одной
транзакции, запись в `admin_audit_log`, повторная сверка. Журнал не меняется и не удаляется.
В Docker Compose rebuild запускается в контейнере `worker`: у роли Worker есть `UPDATE`
`player_scores`, у роли API — нет (DEC-061).

Alternatives:

- Автоисправление на read path: скрывает ошибки (§32.3).
- Удалять записи журнала до совпадения сумм: уничтожает аудит.

Rationale:
Журнал — источник истины, агрегат пересоздаваем.

Consequences:
Rebuild блокирует начисления на время пересчёта; перед ним нужен backup базы (DEC-064).

## DEC-063: Migration v1.4 requires empty scoring tables

Status: Accepted (§33.1)

Context:
До v1.4 ставки и очки ссылались на произвольные UUID без пользователей. Внешние ключи на
`users` для таких строк создать нельзя.

Decision:
Миграция `20261210170000_v1_4_users_rates_ordering` останавливается с ошибкой, если в `bets`,
`player_scores`, `score_ledger` или `processed_events` есть строки. Пользователи не
придумываются.

Alternatives:

- Создавать пользователей-заглушки по `player_id`: учётные записи без email и пароля.
- Удалять старые данные в миграции: молчаливая потеря истории.

Rationale:
Данных до v1.4 — только локальные тестовые; честная ошибка лучше синтетических пользователей.

Consequences:
Локальное окружение пересоздаётся: `docker compose down -v`, затем миграции заново. Команда
удаляет volumes вместе со всеми данными — это допустимо только для локального тестового
окружения. Базу с ценными данными сначала сохраняют (`pnpm db:backup`, DEC-064) и переносят
отдельной data migration: сопоставить старые `playerId` с учётными записями `users`, перевести
`winAmount` из gross в net (DEC-044), заполнить новые `NOT NULL`-поля. В проекте её нет —
известное ограничение. Файл миграции v1.4 не меняется: она уже могла быть применена.

## DEC-064: Backup and restore drill

Status: Accepted (§33.1, §33.3)

Context:
§33.3: backup считается проверенным только после восстановления — восстановить БД отдельно,
запустить совместимую версию приложения, выполнить health checks и reconciliation. Backup нужен
перед destructive-миграцией (§33.1) и перед rebuild агрегата (DEC-062).

Decision:

- `pnpm db:backup` (`scripts/backup.sh`): `pg_dump` в формате custom в контейнере `postgres` от
  имени владельца схемы; файл с правами 600 принимается, только если его читает
  `pg_restore --list`.
- `pnpm db:restore <файл> [база]` (`scripts/restore.sh`) восстанавливает только в новую базу:
  существующую базу и `POSTGRES_DB` не трогает. Кластерные роли процессов в дамп не входят —
  скрипт создаёт их без LOGIN, затем `pg_restore` одной транзакцией, health checks (миграции
  применены полностью, число строк) и `reconcile` dry-run в одноразовом контейнере `worker`.

Alternatives:

- Восстанавливать поверх рабочей базы: ошибка в дампе или в команде уничтожает рабочие данные.
- Архив WAL и PITR: нужны хранилище и инфраструктура вне локального окружения.

Rationale:
Проверка копии не трогает рабочую базу, а сверка тем же кодом, что в эксплуатации, показывает,
совместима ли копия с версией приложения.

Consequences:
Расписание, retention, шифрование дампов и PITR не автоматизированы. Дамп содержит хеши паролей
и сессии — хранится зашифрованным с ограниченным доступом. Сообщения RabbitMQ в backup не
входят: топологию объявляет приложение при старте, конфигурация брокера — в
`infrastructure/rabbitmq`. Команды и шаги — README, раздел 11.

## DEC-065: Access token checked against its session on every request

Status: Accepted (§23.12; замечание проверяющего)

Context:
DEC-053 оставлял выданный access token действующим до `exp` (до 15 минут) после logout,
logout-all, блокировки и смены роли. Проверяющий не принял этот компромисс.

Decision:

- Access token содержит `sid` — id строки `auth_sessions`, в которой он выпущен. Токен без `sid`,
  с не-UUID или nil-UUID в нём — `401 INVALID_ACCESS_TOKEN` без обращения к БД; токены старого
  формата недействительны, клиент делает refresh.
- Глобальный `JwtAuthGuard` после проверки подписи на каждом запросе делает один запрос по
  первичным ключам `auth_sessions` JOIN `users` (`AccessSessionVerifier`), без кеша; сроки
  сравниваются с `NOW()` базы. Отказы по порядку: сессии нет или она чужая — `401
INVALID_ACCESS_TOKEN`; пользователь не `ACTIVE` — `403 ACCOUNT_BLOCKED`; сессия отозвана или
  истекла — `401 SESSION_REVOKED`; роль в БД не равна роли токена — `403 ROLE_CHANGED`.
  `RolesGuard` берёт сверенную роль.
- Каждый отказ — `auth_access_denied_total{reason}` и warn-лог `securityEvent: auth.access_denied`
  без токена. БД недоступна — `503` (fail closed).

Alternatives:

- Denylist `jti` (Redis или таблица): ещё одна структура, а отзыв всех сессий пользователя и
  смену роли всё равно пришлось бы искать по сессиям.
- Кеш состояния сессии на секунды: окно, в котором отозванный токен ещё работает.
- Укоротить TTL access token: окно меньше, но остаётся.

Rationale:
Сессия уже хранится в БД; запрос по первичным ключам дешёвый, а отзыв становится мгновенным на
всех экземплярах API.

Consequences:
logout, logout-all, блокировка и смена роли действуют на следующем запросе на всех маршрутах,
включая лидерборд и dev-tools. Цена — один запрос к PostgreSQL на каждый аутентифицированный
запрос; без БД защищённые маршруты недоступны.

## DEC-066: Shared rate limits in PostgreSQL

Status: Superseded in part by DEC-071 (v1.4)
Что изменилось: `login_attempts` считает неудачи по паре «email + IP клиента» (ключ `attempt_key`), а не по одному email: чужие неверные пароли больше не закрывают вход владельцу. `rate_limit_counters` и `TRUST_PROXY` — как здесь.
Ранее: Accepted (§23.11; замечание проверяющего)

Context:
Счётчики `@nestjs/throttler` и блокировки входа жили в памяти процесса (DEC-054): у каждого
экземпляра API свой лимит. За обратным прокси без `trust proxy` все клиенты получали адрес
прокси и один общий счётчик.

Decision:

- Миграция `20261211000100_shared_rate_limits`. `rate_limit_counters` — фиксированное окно,
  атомарный UPSERT (`PostgresThrottlerStorage`), время — `NOW()` базы; превышение — `429
RATE_LIMITED` с `Retry-After`. `login_attempts` (`LoginAttemptsService`) — email только как
  SHA-256 нормализованного адреса; блокировка на `AUTH_LOGIN_MAX_FAILURES`-й неудаче, успешный
  вход сбрасывает счётчик.
- Права только у `tournament_api_access` (SELECT, INSERT, UPDATE, DELETE, без TRUNCATE); у Worker
  доступа нет. Истёкшие строки удаляет API не чаще раза в минуту пачками по 1000.
- `TRUST_PROXY` задаёт доверенные прокси для `req.ip` (`trust proxy` Express, `configureApp`):
  `false`/`0`/пусто (по умолчанию), число прокси 1–32 или список IP/CIDR/`loopback`/`linklocal`/
  `uniquelocal`; `true` запрещено — клиент подставил бы любой адрес.

Alternatives:

- Redis: §23.11 допускает любой общий storage, а PostgreSQL уже есть; ещё одна система ради
  счётчиков не нужна.

Rationale:
Один лимит на все экземпляры API без новой инфраструктуры.

Consequences:
На стыке окон возможно до двух лимитов подряд; флуд с одного IP сериализуется на одной строке
счётчика. От `TRUST_PROXY` зависят лимиты, IP сессий и аудит: неверное значение даёт подмену IP
или один счётчик на всех клиентов за прокси.

## DEC-067: Separate RabbitMQ users for API, Worker and CLI

Status: Accepted (§31.4)

Context:
API и Worker входили в брокер одним пользователем — администратором `RABBITMQ_DEFAULT_USER` с
полными правами (DEC-061). Компрометация API давала бы чтение и очистку очередей, публикацию в
retry и DLQ, изменение топологии. §31.4 требует минимальных прав каждого процесса.

Decision:

- У API, Worker и CLI свои пользователи (`tournament_api`, `tournament_worker`,
  `tournament_cli`). Права на vhost `/` — только в `infrastructure/rabbitmq/permissions.json`,
  регулярные выражения с якорями `^…$`: API — write `bet.events`; Worker — configure и write на
  свою топологию (три exchange, `bet.events.queue`, `bet.retry.<метка>.queue`, обе DLQ), read — та
  же топология без DLQ; CLI — write `bet.events`, read `bet.settled.dlq` и `bet.rollback.dlq`.
  Таблица — README, раздел 7.
- Топологию объявляет только Worker (`RabbitMQModule.forWorker()`, режим `declare`), и только он
  вызывает `consume`. API и CLI (`forApi()`, `forCli()`, режим `verify`) пассивно проверяют только
  exchange `bet.events`: RabbitMQ 4.3.8 отвечает 403 на пассивную проверку ресурса без прав. Пока
  топологии нет, публикации ждут, readiness API — 503.
- Пользователей создаёт и обновляет одноразовый сервис `rabbitmq-users`
  (`infrastructure/rabbitmq/users.mjs`, management API, учётные данные администратора) при каждом
  `docker compose up`; `api`, `worker` и `cli` ждут его успешного завершения. У паролей процессов
  и `RABBITMQ_DEFAULT_PASS` нет значений по умолчанию; пароль процесса — не короче 12 символов из
  `[A-Za-z0-9._~-]`; одинаковые имена, в том числе с администратором, останавливают запуск.
  Администратор нужен только management UI и `rabbitmq-users`.
- `RABBITMQ_URL` у каждого контейнера свой, `RABBITMQ_MANAGEMENT_URL` им не передаётся. Команды с
  RabbitMQ в Docker запускает сервис `cli` (профиль `cli`): PostgreSQL — пользователь API,
  RabbitMQ — пользователь CLI. С хоста API и Worker читают один `.env` с пользователем Worker-а:
  его прав хватает обоим.

Alternatives:

- Один пользователь, как раньше: любой процесс мог бы читать и очищать DLQ и менять топологию.
- Топологию объявляет каждый процесс: API и CLI получили бы configure, то есть право удалять и
  пересоздавать очереди.

Rationale:
Каждый процесс может только своё: API — опубликовать событие, Worker — обработать его, CLI —
прочитать DLQ и вернуть событие. Права описаны в одном файле, который применяет `rabbitmq-users`
и читают тесты, как права ролей БД в миграции (DEC-061).

Consequences:

- Новый exchange или очередь требует прав в `permissions.json`, иначе процесс получит
  `ACCESS_REFUSED` (403).
- Topic permissions не заданы: API и CLI могут публиковать в `bet.events` с любым routing key;
  `eventType` с ним сверяет consumer (DEC-023).
- Read на DLQ у CLI разрешает и `basic.consume`, и purge: отдельного права только на `basic.get`
  нет.
- Integration- и E2E-тесты подключаются к тестовому брокеру администратором. Права проверяют
  `test/unit/rabbitmq/rabbitmq-permissions.spec.ts` и
  `test/integration/rabbitmq-permissions.spec.ts`: второй создаёт временных пользователей тем же
  `users.mjs` через management API (`localhost:55673`, `RABBITMQ_MANAGEMENT_API`) и проверяет на
  реальном брокере каждое право и каждый отказ.
- Существующему `.env` нужны шесть строк `RABBITMQ_API_*`, `RABBITMQ_WORKER_*`, `RABBITMQ_CLI_*`
  из `.env.example`, иначе `rabbitmq-users` завершается с ошибкой и `api` и `worker` не
  запускаются; том брокера пересоздавать не нужно (README, раздел 10).

## DEC-068: Audited DLQ replay limited to one pass

Status: Accepted (§29.4, §31.2)

Context:
`dlq:redrive` (DEC-041) возвращал события сразу, без записи о том, кто и зачем. §29.4 требует
безопасного replay с аудитом. Кроме того, событие, которое после возврата снова не прошло
обработку, Worker кладёт в конец DLQ новой копией, и тот же запуск забирал её снова, пока не
упирался в `--limit`: в отчёте встречался `redriveCount` 99.

Decision:

- По умолчанию — dry-run. Возврат — только с `--confirm`, `--reason` (до 500 символов) и
  `--actor` (до 320): запись `admin_audit_log` (action `dlq.replay`, очереди, лимиты, фильтры)
  делается до возврата первого сообщения, без неё возврата нет. `--dry-run` оставлен для
  совместимости, вместе с `--confirm` — ошибка.
- Фильтры: `--queue`, `--error-code` (`x-error-code`, у старых копий `x-last-error-code`),
  `--event-id`, `--bet`.
- Один запуск берёт из каждой DLQ не больше сообщений, чем в ней было в начале: граница —
  `messageCount` первого `basic.get-ok` плюс 1. Новая копия вернувшегося в DLQ события ждёт
  следующего запуска. Не подошедшие под фильтры сообщения, как и раньше, до конца команды не
  подтверждаются и в этом запуске повторно не выдаются.
- DLQ читает пользователь RabbitMQ CLI (DEC-067); в Docker — сервис `cli`.

Alternatives:

- Возврат по умолчанию и dry-run по флагу (DEC-041): запуск без фильтров по ошибке вернул бы всю
  DLQ без записи в аудите.
- Запоминать `eventId`, возвращённые в этом запуске, и пропускать их копии: копии других событий,
  попавших в DLQ во время запуска, команда всё равно брала бы.

Rationale:
Возврат меняет рейтинг: без исполнителя и причины его не разобрать после инцидента. Граница по
содержимому DLQ на старте даёт каждому событию не больше одной попытки за запуск.

Consequences:

- Сообщения, попавшие в DLQ во время запуска, ждут следующего.
- HTTP API для replay не сделан: §29.4 его допускает («могут предоставлять»), но не требует.
  Вернуть события может только оператор с доступом к сервису `cli` (DEC-067); исполнитель и
  причина обязательны и пишутся в `admin_audit_log` до первого возврата.
- Проверено unit-тестами (`test/unit/events/dead-letter-redrive.spec.ts`: вернувшееся во время
  запуска событие не берётся снова, всё, что было в DLQ на старте, берётся) и E2E
  (`test/e2e/recovery.e2e-spec.ts`: событие с неизвестной валютой за запуск возвращается один раз,
  его копия в DLQ — с `x-redrive-count` 1).

## DEC-069: Rates are never changed retroactively

Status: Accepted (§28.2, §28.3, §32)

Context:
DEC-046 принимал новую версию курсов, если её `effective_from` позже последней
зарегистрированной, даже когда уже были рассчитанные ставки с `settled_at` не раньше этого
момента: в логе было только предупреждение. После такой регистрации два события с одним
`settledAt` получали разные курсы в зависимости от того, когда их обработал Worker (замечание
проверки F-01: 1.08 и 1.08375 для одного момента), а сверка этого не видела. Кроме того,
регистрация не была выстроена с расчётом: версия могла появиться между выбором курса и `COMMIT`
расчёта по прежней.

Decision:

- Новая версия не регистрируется, если есть ставки с `settled_at >= effective_from`, в том
  числе для первой версии: Worker не запускается с ошибкой `CURRENCY_RATES_EFFECTIVE_FROM …
is not after bets that are already settled: N bet(s) settled at or after it, the latest at …`.
  Проверяются все ставки с `settled_at`, включая `ROLLED_BACK`: их курс тоже выбран по прежней
  версии.
- Регистрация и расчёт выстроены одной advisory-блокировкой: регистрация берёт её эксклюзивно
  (`pg_advisory_xact_lock`), расчёт — разделяемо (`pg_advisory_xact_lock_shared`) в
  `findRate`, до `COMMIT` своей транзакции. Расчёты друг другу не мешают; регистрация ждёт
  начатые расчёты и видит их ставки (READ COMMITTED: снимок данных берётся после ожидания), а
  расчёты, начатые во время регистрации, ждут её и выбирают курс уже с новой версией. Ожидание
  ограничено `lock_timeout`: регистрация повторяется (до 5 попыток), расчёт уходит в
  ограниченный retry (DEC-036).
- `pnpm reconcile` проверяет курс каждой рассчитанной ставки (`SETTLED`, `ROLLED_BACK`): версия,
  выбранная по `settled_at` тем же правилом, что при расчёте, и курс валюты в ней должны
  совпадать с `rate_config_version` и `exchange_rate_usd` ставки. Расхождения — `rateIssues` в
  отчёте, `consistent: false`, код выхода 2.

Alternatives:

- Предупреждение в логе (DEC-046): расхождение остаётся в данных и не видно в сверке.
- Пересчитать уже рассчитанные ставки по новой версии: меняет начисленные очки задним числом,
  §28.3 и неизменяемый журнал (DEC-001) этого не допускают.
- Отсчитывать «задним числом» от времени регистрации, а не от `settled_at`: отложенные события с
  ранним `settledAt` всё равно получили бы разные курсы.
- `SERIALIZABLE` для расчёта и регистрации: конфликт обнаруживается только при `COMMIT`, ценой
  serialization failure и повтора, а обработка событий построена на READ COMMITTED и явных
  блокировках (§21.6, §21.7); блокировка выражает правило прямо.

Rationale:
Одно событие и один `settledAt` дают один курс независимо от длины очереди и момента
перезапуска Worker. Ошибка оператора останавливает старт, а не портит данные.

Consequences:

- Новый курс вступает в силу с момента позже последней рассчитанной ставки; надёжнее всего —
  момент в будущем (README, раздел 4). Исправить курс уже рассчитанной ставки можно только
  корректирующим событием, rebuild агрегата расхождение курса не устраняет.
- Каждый расчёт берёт разделяемую advisory-блокировку: пока регистрируется новая версия (доли
  секунды при старте Worker), расчёты ждут.
- Проверено unit-тестами (`currency-rate-snapshot.service.spec.ts`), integration-тестами
  (`rate-snapshots.spec.ts`: отказ при ставке ровно в `effective_from` и раньше, регистрация
  через 1 мс после неё; регистрация ждёт начатый расчёт и видит его ставку; расчёт ждёт начатую
  регистрацию и берёт её курс; `reconciliation.spec.ts`: ставка с чужой версией или курсом — в
  `rateIssues`). Без каждой из трёх частей соответствующие тесты падают.

## DEC-070: Currency support decided by the snapshot at settledAt

Status: Accepted (§26.2, §28.3, §28.4)

Context:
Парсер события отклонял валюту, которой нет в `CURRENCY_SCALES` текущей конфигурации Worker
(`UNSUPPORTED_CURRENCY`), ещё до транзакции. Событие, отложенное до удаления валюты из
конфигурации, уходило в DLQ, хотя snapshot, действовавший на его `settledAt`, курс этой валюты
содержит (замечание проверки F-02). Это то же, от чего §28.3 защищает курс: результат зависел
бы от того, когда событие обработано.

Decision:

- Парсер проверяет только формат кода (`^[A-Z]{3}$`). Поддерживается ли валюта, решает
  `findRate` в транзакции settlement: версия, действовавшая на `settledAt`, есть, а валюты в ней
  нет — `UNSUPPORTED_CURRENCY` (PERMANENT, DLQ) с `settledAt` и версией в деталях; версии на
  `settledAt` нет — `RATE_SNAPSHOT_NOT_FOUND`. Список валют §26.2 — валюты snapshot на
  `settledAt`.
- Scale суммы проверяется по правилу валюты из `CURRENCY_SCALES`; у валюты, которой в текущей
  конфигурации нет, правила нет, и сумма ограничена 8 знаками — точностью хранения
  `NUMERIC(20,8)` (`AMOUNT_MAX_SCALE`), без молчаливого округления.

Alternatives:

- Проверять валюту по объединению валют всех версий: событие с поздним `settledAt` в убранной
  валюте прошло бы парсер, но всё равно не получило бы курс.
- Хранить scale в snapshot: точность сумм — правило контракта, а не курса; для этого пришлось
  бы менять схему уже опубликованных версий.

Rationale:
Курс и поддержка валюты определяются одним источником — историей snapshot на `settledAt`, —
поэтому отложенное событие рассчитывается так же, как если бы пришло вовремя.

Consequences:

- Событие в неизвестной валюте проходит разбор и отклоняется в транзакции settlement: с тем же
  кодом `UNSUPPORTED_CURRENCY`, но после проверки игрока (неизвестный игрок — раньше,
  `PLAYER_NOT_FOUND`).
- Валюта, убранная из конфигурации, для событий с `settledAt` до новой версии считается по
  старой версии, для более поздних — `UNSUPPORTED_CURRENCY`.
- Проверено unit-тестами (`event-parser.spec.ts`, `currency-rate-snapshot.service.spec.ts`,
  `bet-events.consumer.spec.ts`), integration-тестом (`rate-snapshots.spec.ts`: THB, убранная
  из новой версии, рассчитывается по прежней) и E2E (`rate-change.e2e-spec.ts`: отложенное
  событие в THB — по курсу v1, событие после смены — в DLQ с `UNSUPPORTED_CURRENCY`). Без
  исправления E2E-тест падает.

## DEC-071: Login lockout by email and client IP

Status: Accepted (§23.11; замечание проверки)

Context:
DEC-066 считал неудачные входы по одному email: любой, кто знает чужой email, пятью неверными
паролями со своего адреса закрывал вход владельцу на `AUTH_LOGIN_LOCKOUT_SECONDS` и мог повторять
это бесконечно (замечание проверки: «пять неверных паролей к чужому email блокируют вход
владельцу»).

Decision:

- Ключ `login_attempts` — SHA-256 пары «нормализованный email + IP клиента» (`attempt_key`,
  миграция `20261211120000_login_attempts_per_client`). IP — тот же, что у rate limit и сессий:
  адрес соединения или клиента за доверенным прокси (`TRUST_PROXY`, DEC-066). Прежние счётчики по
  одному email миграция удаляет: разложить их по адресам нельзя.
- `AUTH_LOGIN_MAX_FAILURES` неудач подряд с одного адреса блокируют вход по этому email только с
  этого адреса; успешный вход сбрасывает счётчик своей пары. Ответы прежние: `401
INVALID_CREDENTIALS`, `429 LOGIN_TEMPORARILY_LOCKED` с `Retry-After`.
- Общего для email порога нет.

Alternatives:

- Счётчик по email (DEC-066): блокировку владельца вызывает кто угодно.
- Два счётчика — по паре и по email с более высоким порогом: порог по email возвращает ту же
  атаку, только с нескольких адресов.
- CAPTCHA или растущая задержка вместо блокировки: §23.11 требует временной блокировки, CAPTCHA
  нужен фронтенд.

Rationale:
Блокировка останавливает того, кто подбирает пароль, а не владельца учётной записи.

Consequences:

- Перебор пароля одного email с многих адресов ограничен на каждом адресе блокировкой и rate
  limit входа (`AUTH_RATE_LIMIT_*`), а в сумме — только стоимостью Argon2id и длиной пароля (от
  12 символов). Против распределённого перебора нужен внешний слой (WAF, CAPTCHA) — README,
  раздел 16.
- Клиенты за одним NAT делят счётчик: перебор с общего адреса закрывает вход этому email для
  всех за этим адресом, но не для владельца с другого адреса.
- За прокси без верного `TRUST_PROXY` все клиенты — один адрес, и блокировка снова общая.
- Проверено unit-тестами (`login-attempts.spec.ts`: ключ пары, вычисленный независимо;
  `auth.service.spec.ts`: чужие неудачи с другого адреса не закрывают вход владельцу),
  integration (`rate-limits.spec.ts`: ключ, вычисленный в SQL, сброс только своего адреса), E2E
  (`auth.e2e-spec.ts`: два экземпляра API делят счётчик одного адреса, владелец с другого
  открыт) и вручную на Docker Compose: после пяти неверных паролей с хоста вход с хоста — `429`,
  из контейнера Worker-а (другой адрес) — `200`.

## DEC-072: Login CSRF: JSON bodies only and trusted Origin

Status: Accepted (§23.8, §31.3; замечание проверки)

Context:
`register` и `login` не аутентифицированы cookie, поэтому CSRF-заголовка у них не было (DEC-053),
но они выставляют refresh cookie. API принимал тело `application/x-www-form-urlencoded`, а такую
форму браузер отправляет с чужого сайта без preflight: страница злоумышленника могла «войти»
браузер жертвы под учётной записью злоумышленника (login CSRF; замечание проверки).

Decision:

- Тело запроса API — только JSON. Тело другого типа, в том числе всё, что HTML-форма отправляет
  без preflight (`application/x-www-form-urlencoded`, `multipart/form-data`, `text/plain`),
  отклоняется `415 UNSUPPORTED_MEDIA_TYPE` до разбора и до маршрута (`requireJsonBody`,
  `main.ts`); парсер urlencoded не подключается. Запросы без тела (`Content-Length: 0`) не
  проверяются.
- `register` и `login` проверяют `Origin` (`TrustedOriginGuard`): значение не из `CORS_ORIGINS` —
  `403 CSRF_REJECTED`; запрос без `Origin` (curl, серверный клиент) — не браузерный и проходит.
- Отказы до маршрута (`413`, `415`, неверный JSON) получают `requestId` и пишутся в лог: request
  ID назначается первым middleware (`requestIdMiddleware`), раньше разбора тела.

Alternatives:

- `X-CSRF-Protection` и на входе: тело в JSON уже требует preflight, а заголовок не нужен
  клиентам без браузера; проверка `Origin` закрывает тот же путь без изменения контракта.
- Только `SameSite` cookie: `lax` не мешает запросу с чужого сайта выставить cookie в ответе.
- Принимать формы и проверять только `Origin`: браузеры могут не передать `Origin` (политики
  referrer, старые клиенты), а форма тогда прошла бы.

Rationale:
Два независимых рубежа: форма с чужого сайта не проходит по типу тела, JSON с чужого сайта — ни
через CORS preflight, ни через проверку `Origin`.

Consequences:

- Клиент API обязан отправлять тело с `Content-Type: application/json` (так и описано в
  контракте §26.4); формы и `text/plain` больше не принимаются ни одним endpoint.
- Проверено unit-тестами (`http-pipeline.spec.ts`: 415 для форм и `text/plain` с `requestId`,
  403 для JSON с чужим `Origin`, 200 со своим или без `Origin`, logout без тела — 204;
  `all-exceptions.filter.spec.ts`), E2E (`auth.e2e-spec.ts`: форма и JSON с чужого сайта не
  создают сессию и cookie) и вручную на Docker Compose. Без middleware, без guard или без раннего
  request ID соответствующие тесты падают.

## DEC-073: API readiness does not depend on RabbitMQ

Status: Accepted (§22.5; замечание проверки)

Context:
После разделения на процессы (DEC-060) API сообщений не потребляет: брокер ему нужен только для
публикации dev-tools. Но readiness API требовал соединения с RabbitMQ и объявленной Worker-ом
топологии, поэтому при остановке брокера Docker и балансировщик снимали API, хотя рейтинг и
аутентификация работали (замечание проверки: «если упал RabbitMQ, проверка готовности API
отвечает 503, хотя рейтинг работает»).

Decision:

- `GET /health/ready` API — 200, если PostgreSQL отвечает и остановка не идёт.
  `checks.rabbitmq` остаётся в ответе справочно: состояние соединения публикации и топологии.
  Метрика `app_ready` API следует тому же правилу.
- Readiness Worker-а не изменился: без RabbitMQ он не готов, потому что потребляет события.
- В Docker Compose API по-прежнему стартует после здорового RabbitMQ (`depends_on`), а
  healthcheck API — `/health/ready`.

Alternatives:

- Оставить RabbitMQ в readiness API: недоступность брокера снимает с трафика функции, которым он
  не нужен.
- Отдельный readiness для dev-tools: публикация и так отвечает отказом с причиной, а отдельная
  проверка не нужна оркестратору.

Rationale:
Readiness отвечает на вопрос, можно ли слать трафик этому процессу: API без брокера обслуживает
всё, кроме публикации тестовых событий.

Consequences:

- Пока брокер недоступен, публикация dev-tools отклоняется (`PUBLISH_FAILED`), а о проблеме
  сообщают алерты `RabbitMQDown` и `ConsumerUnavailable` и readiness Worker-а.
- Проверено unit-тестами (`health.service.spec.ts`: API готов без RabbitMQ и до объявления
  топологии, не готов без PostgreSQL), E2E (`observability.e2e-spec.ts`: при остановке брокера
  readiness API — 200 с `rabbitmq: down`, `app_ready` API — 1, рейтинг — 200, Worker — не готов
  и снова готов после восстановления) и вручную на Docker Compose.

## DEC-074: The API role inserts only the zero score row

Status: Accepted (§23.3.1, §31.4; замечание проверки)

Context:
Регистрация создаёт строку `player_scores` с нулём в той же транзакции, что и пользователя
(DEC-045), поэтому у роли API было `INSERT` на всю таблицу. Значит, скомпрометированный API мог
вставить строку рейтинга с любым счётом (замечание проверки).

Decision:

- Миграция `20261211130000_player_scores_api_zero_row`: `REVOKE INSERT` на таблицу у
  `tournament_api_access` и `GRANT INSERT (player_id)` — только колонка игрока. У `updated_at`
  теперь `DEFAULT CURRENT_TIMESTAMP`, у `total_score` — прежний `DEFAULT 0`.
- Регистрация вставляет только `player_id`: счёт и время задают значения по умолчанию базы.
- Права Worker-а не изменились: начисляет и обновляет агрегат только он.

Alternatives:

- Функция `SECURITY DEFINER`, создающая нулевую строку: тот же результат, но лишний объект схемы
  и ещё один владелец прав.
- Создавать строку Worker-ом при первом событии: противоречит P0 «все зарегистрированные игроки
  в рейтинге с регистрации» (DEC-045).

Rationale:
Право выражает ровно то, что нужно API: «этот игрок есть в рейтинге с нулём», и ничего больше.

Consequences:

- `INSERT` с `total_score` или `updated_at` от роли API — `permission denied`, `UPDATE` у неё нет.
- Проверено integration-тестами на реальных сессиях ролей (`database-privileges.spec.ts`:
  колоночные права, отказ вставки со счётом и со своим временем, регистрация от роли API даёт
  `0.000000` и текущее время) и вручную на Docker Compose (регистрация через API, отказ вставки
  со счётом пользователем `tournament_api`).

## DEC-075: Runtime image keeps only packages reachable from the apps

Status: Accepted (§14, §33.5; замечание проверки)

Context:
С переходом на pnpm (DEC-060) production-зависимости ставит `pnpm install --prod`. У
`@prisma/client` в lock-файле необязательные peer-зависимости `prisma` и `typescript`, и pnpm
разрешает их из корневых devDependencies: в рабочий образ попадали Prisma CLI с Prisma Studio и
React, TypeScript и `node_modules/.bin` — около 290 MB лишнего (замечание проверки). Настройка
`resolve-peers-from-workspace-root=false` lock-файл не меняет.

Decision:

- После `pnpm install --prod` в стадии `prod-deps` работает
  `infrastructure/docker/prune-runtime-modules.mjs`: обход от зависимостей `apps/api` и
  `apps/worker` (dependencies, optionalDependencies и обязательные peerDependencies, с
  разрешением путей как у Node.js); недостижимые пакеты, `node_modules/.bin` и пустые scope
  удаляются. Необязательные peer-зависимости не обходятся. Обязательная зависимость, которой
  нет, — ошибка сборки до удаления; `--forbid prisma,typescript` — ошибка, если они остались.
- CI (задача `docker`) проверяет, что в runtime-образе нет `prisma`, `typescript` и
  `node_modules/.bin`, и печатает размер образа.

Alternatives:

- Удалять `prisma` и `typescript` по имени: новая транзитивная зависимость инструментов снова
  попала бы в образ незаметно; обход по графу удаляет всё, что не нужно коду.
- Убрать `prisma` из devDependencies: Prisma CLI нужен разработке и `migrator`.

Rationale:
В образе остаётся только то, что код API и Worker-а может загрузить, — меньше размер и
поверхность атаки.

Consequences:

- `node_modules` образа — 156 MB вместо 386 MB: удалены 123 пакета из 317, остались 194. Размер
  всего образа зависит от хранилища Docker: с хранилищем containerd (по умолчанию в Docker Desktop)
  `docker image ls` показывает 447 MB вместо 744 MB, сумма несжатых слоёв — 345 MB вместо 586 MB; CI
  (GitHub Actions) печатает 301 MB. Prisma CLI есть только в `migrator`.
- Каждый `require` пакета в скомпилированном коде API, Worker-а и CLI-скриптов разрешается в образе
  (проверка по `apps/*/dist`: 22 импорта пакетов) — как и до очистки. Стек Docker Compose на новом
  образе поднят и проверен вручную (регистрация, вход, рейтинг, остановка RabbitMQ).
- Проверено unit-тестом (`prune-runtime-modules.spec.ts`: дерево с workspace-ссылкой,
  необязательными и обязательными peer, вложенными версиями и платформенной необязательной
  зависимостью); если обходить необязательные peer, тест падает.

## DEC-076: Explicit test mode for the original leaderboard call

Status: Accepted (§10.1; замечание проверки)

Context:
Исходный контракт задания вызывает рейтинг одним заголовком `X-Player-Id`. С IAM (DEC-052) такой
вызов получал `401`: рейтинг требует access token. §10.1 v1.4 допускает для исходного вызова
«явно включаемый test mode, но не production bypass» (замечание проверки: «вызов рейтинга как в
задании, только с X-Player-Id, возвращает 401»).

Decision:

- `LEADERBOARD_PLAYER_HEADER_TEST_MODE=true` включает режим: `GET /api/v1/leaderboard` без
  `Authorization` с `X-Player-Id` возвращает рейтинг, где `currentPlayer` — этот игрок. Запрос с
  токеном проверяется как обычно (`X-Player-Id` должен совпадать с `sub`); без токена и без
  заголовка — `401 AUTHENTICATION_REQUIRED`.
- Режим действует только на маршрутах с меткой `@PlayerHeaderTestMode()` — сейчас один рейтинг;
  `JwtAuthGuard` пропускает такой запрос, только если режим включён и заголовок передан.
- При `NODE_ENV=production` режим запрещён: API не запускается с `"LEADERBOARD_PLAYER_HEADER_TEST_MODE"
must be false when NODE_ENV=production…`. Включённый режим — предупреждение в логе при старте.
- В Docker Compose API работает с `NODE_ENV=production`; тестовый режим включается вместе с
  `API_NODE_ENV=development`.

Alternatives:

- Принимать `X-Player-Id` без токена всегда: заголовок подменяем, любой клиент видит позицию
  любого игрока (DEC-052).
- Включать режим автоматически вне production: режим должен быть явным решением, а не
  следствием `NODE_ENV`.

Rationale:
Исходный вызов задания проверяется без ослабления аутентификации в production.

Consequences:

- В тестовом режиме заголовок ничего не доказывает: режим — только для проверки исходного
  контракта.
- Проверено unit-тестами (конфигурация: запрет в production и явное включение; guard: метка,
  флаг и заголовок — все три условия; `leaderboard-identity.spec.ts`), E2E
  (`leaderboard-api.e2e-spec.ts`: исходный вызов в тестовом режиме) и вручную на Docker Compose:
  с `API_NODE_ENV=development` — `200`, без режима — `401`, режим с `production` — API не
  запускается.
