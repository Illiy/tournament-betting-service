# DECISIONS.md

Журнал решений Tournament Betting Service: спорные вопросы и причины выбора.
Формат записи — из §15.3 технической документации: `Status`, `Context`, `Decision`,
`Alternatives`, `Rationale` (обоснование), `Consequences`.

Записи разделены на три части:

1. [Обязательные решения](#часть-1-обязательные-решения-153) — таблица §15.3.
2. [Открытые вопросы §20](#часть-2-открытые-вопросы-20) — выбранные допущения: уточнить
   их у работодателя было нельзя, поэтому они зафиксированы здесь и реализованы последовательно.
3. [Решения, которых нет в технической документации](#часть-3-решения-которых-нет-в-технической-документации) —
   места, где документация не давала ответа или его пришлось уточнить при реализации.

## Оглавление

### Таблица §15.3

| Вопрос                                 | Решение                                   | Запись                                               |
| -------------------------------------- | ----------------------------------------- | ---------------------------------------------------- |
| Как избежать повторного начисления?    | `eventId` + уникальное ограничение        | [DEC-001](#dec-001-idempotency-strategy)             |
| Где хранить историю очков?             | Append-only `score_ledger`                | [DEC-002](#dec-002-append-only-score-ledger)         |
| Как быстро получать рейтинг?           | Агрегированная `player_scores`            | [DEC-003](#dec-003-aggregated-player-scores)         |
| Как выполнять rollback?                | Компенсирующая запись `DEBIT`             | [DEC-004](#dec-004-rollback-as-compensating-debit)   |
| Как хранить финансовые значения?       | `NUMERIC` и Decimal                       | [DEC-005](#dec-005-numeric-and-decimal-arithmetic)   |
| Какой курс применять?                  | Курс из конфигурации на момент settlement | [DEC-006](#dec-006-exchange-rate-from-configuration) |
| Как обрабатывать временные ошибки?     | Ограниченный retry + DLQ                  | [DEC-007](#dec-007-limited-retry-and-dlq)            |
| Как сортировать одинаковые баллы?      | Детерминированный tie-break по UUID       | [DEC-008](#dec-008-tie-break-by-player-uuid)         |
| Как обрабатывать out-of-order события? | Версии событий и переходы состояний       | [DEC-009](#dec-009-out-of-order-events)              |
| Нужна ли отдельная таблица игроков?    | Не требуется для текущего контракта       | [DEC-010](#dec-010-no-players-table)                 |
| Нужен ли внешний сервис курсов?        | Нет, курсы задаются конфигурацией         | [DEC-011](#dec-011-no-external-rates-service)        |

### Открытые вопросы §20

| №   | Вопрос                                                                            | Принятое допущение                                                          | Запись                                                      |
| --- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | `winAmount` — чистая прибыль или полная выплата?                                  | Используется как передано: очки = `winAmount` × курс, `stake` не вычитается | [DEC-012](#dec-012-winamount-is-used-as-reported)           |
| 2   | Может ли `winAmount` быть равен нулю?                                             | Да; отрицательные значения отклоняются                                      | [DEC-013](#dec-013-zero-winamount-is-allowed)               |
| 3   | Допускаются ли дробные очки и какая точность?                                     | Да, 6 знаков после точки                                                    | [DEC-014](#dec-014-fractional-points-with-6-decimal-places) |
| 4   | Какое правило округления?                                                         | `ROUND_HALF_UP`, один раз, в `ScoringService`                               | [DEC-015](#dec-015-round_half_up-in-one-place)              |
| 5   | Можно ли расширить контракт `eventId`, `eventType`, `eventVersion`, `occurredAt`? | Да, используется расширенный контракт §5.1–5.2                              | [DEC-016](#dec-016-extended-event-contract)                 |
| 6   | Может ли rollback прийти раньше settlement?                                       | Да, это штатная ситуация                                                    | [DEC-017](#dec-017-rollback-before-settlement)              |
| 7   | Гарантируется ли порядок событий одной ставки?                                    | Нет; порядок восстанавливается по `eventVersion`                            | [DEC-009](#dec-009-out-of-order-events)                     |
| 8   | Rollback неизвестной ставки: retry, parking queue или DLQ?                        | Ограниченный retry, затем DLQ                                               | [DEC-017](#dec-017-rollback-before-settlement)              |
| 9   | Какой tie-break при одинаковых очках?                                             | UUID игрока по возрастанию                                                  | [DEC-008](#dec-008-tie-break-by-player-uuid)                |
| 10  | Учитывать ли игроков с нулевым счётом?                                            | Да, пока у игрока есть строка в `player_scores`                             | [DEC-018](#dec-018-players-with-zero-score-stay-ranked)     |

### Решения, которых нет в технической документации

| Запись                                                                            | Тема                                                        |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| [DEC-019](#dec-019-nestjs-11-on-nodejs-22)                                        | NestJS 11 вместо 12 на Node.js 22                           |
| [DEC-020](#dec-020-amqp-client-and-reconnection)                                  | Клиент RabbitMQ и переподключение                           |
| [DEC-021](#dec-021-prisma-7-with-raw-sql-for-critical-statements)                 | Prisma 7 и SQL для критичных запросов                       |
| [DEC-022](#dec-022-whole-transaction-retry-on-deadlock-and-serialization-failure) | Повтор всей транзакции при deadlock и serialization failure |
| [DEC-023](#dec-023-event-validation-rules)                                        | Правила валидации событий                                   |
| [DEC-024](#dec-024-business-conflicts-go-to-the-dlq)                              | Бизнес-конфликты уходят в DLQ                               |
| [DEC-025](#dec-025-leaderboard-snapshot-and-query-plans)                          | Снимок лидерборда и планы запросов                          |
| [DEC-026](#dec-026-http-errors-and-request-id)                                    | Ошибки HTTP и request ID                                    |
| [DEC-027](#dec-027-health-checks-and-graceful-shutdown)                           | Health checks и graceful shutdown                           |
| [DEC-028](#dec-028-structured-logs-without-secrets)                               | Структурированные логи без секретов                         |
| [DEC-029](#dec-029-metrics-on-a-separate-internal-port)                           | Метрики на отдельном внутреннем порту                       |
| [DEC-030](#dec-030-monitoring-stack-and-alert-rules)                              | Стек мониторинга и правила алертов                          |
| [DEC-031](#dec-031-observability-scope-limits)                                    | Границы observability                                       |
| [DEC-032](#dec-032-docker-images-and-local-environment)                           | Docker-образы и локальное окружение                         |
| [DEC-033](#dec-033-test-infrastructure)                                           | Тестовая инфраструктура                                     |
| [DEC-034](#dec-034-producer-cli-and-seed-script)                                  | CLI Producer и seed-скрипт                                  |
| [DEC-035](#dec-035-continuous-integration)                                        | Continuous Integration                                      |

---

## Часть 1. Обязательные решения (§15.3)

## DEC-001: Idempotency strategy

Status: Accepted

Context:
RabbitMQ доставляет сообщения at-least-once: одно сообщение может прийти повторно —
после сбоя между COMMIT в PostgreSQL и ACK, после переподключения, после retry.
COMMIT и ACK не образуют общей транзакции (§8.3, §21.1).

Decision:
Каждое событие несёт `eventId` (UUID). Первая операция бизнес-транзакции —
регистрация события в inbox `processed_events`:

```sql
INSERT INTO processed_events (event_id, event_type) VALUES ($1, $2)
ON CONFLICT (event_id) DO NOTHING
RETURNING event_id;
```

Строка вернулась — транзакция применяет бизнес-эффект. Не вернулась — событие уже
обработано: транзакция фиксируется без изменений, сообщение подтверждается (ACK), растёт
`bet_events_duplicate_total`. Регистрация и все бизнес-изменения выполняются в одной
транзакции через один transaction client (`TransactionRunner.run`). Вторая линия защиты —
`UNIQUE (score_ledger.event_id)` и `UNIQUE (score_ledger.bet_id, type)`.

Alternatives:

- Проверять только состояние ставки: не отличает повтор того же события от другого
  события той же ставки.
- Отдельный Redis lock: ещё одна система, блокировка не атомарна с COMMIT PostgreSQL.
- Регистрировать `eventId` отдельной транзакцией: сбой между транзакциями пометит событие
  обработанным без бизнес-эффекта.
- Считать идентификатором события AMQP `messageId`: значение зависит от транспорта
  (см. DEC-016).

Rationale:
Гарантию даёт уникальный индекс PostgreSQL, а не порядок операций в коде. Конкурирующие
вставки одного `eventId` сериализуются индексом: если первая транзакция откатится, вторая
зарегистрирует событие; если первая зафиксируется, вторая увидит конфликт.

Consequences:
At-least-once доставка даёт effectively-once бизнес-эффект для каждого `eventId`.
`processed_events` растёт на строку за событие (очистка — в Known Limitations README).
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

Status: Accepted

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

Status: Accepted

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

Consumer публикует копию в retry exchange с заголовками `x-retry-attempt` и
`x-last-error-code`, ждёт publisher confirm и только после этого подтверждает оригинал.
Если копию опубликовать не удалось, оригинал возвращается в очередь через 1 секунду —
сообщение не теряется. Попыток не больше `RABBITMQ_MAX_RETRIES` (по умолчанию 5
с задержкой 10 с).

Категории ошибок:

| Категория       | Коды                                                                                                                                                                        | Действие          |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| Временная       | `BET_NOT_FOUND`, `DATABASE_UNAVAILABLE`, `DATABASE_TRANSACTION_FAILED`, `UNEXPECTED_ERROR`                                                                                  | retry, затем DLQ  |
| Постоянная      | `MALFORMED_MESSAGE`, `VALIDATION_FAILED`, `EVENT_TYPE_MISMATCH`, `UNSUPPORTED_CURRENCY`, `SCORE_OUT_OF_RANGE`, `SCORE_INVARIANT_VIOLATION`, `DATABASE_CONSTRAINT_VIOLATION` | сразу DLQ         |
| Бизнес-конфликт | `INVALID_STATE_TRANSITION`, `PLAYER_MISMATCH`, `STALE_EVENT_VERSION`                                                                                                        | запись в лог, DLQ |
| Дубликат        | —                                                                                                                                                                           | ACK без эффекта   |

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
Сообщение в DLQ сохраняет `x-retry-attempt`, `x-last-error-code` и `x-death`; причина
видна в логе (`errorCode`, `reason`) и в метриках (`bet_event_dlq_total{error_code}`),
а алерт `DLQMessagesDetected` сообщает о появлении сообщений. `UNEXPECTED_ERROR`
считается временной: неизвестная ошибка, например сетевой сбой драйвера, не должна
отправлять событие в DLQ с первой попытки, а число повторов всё равно ограничено.

## DEC-008: Tie-break by player UUID

Status: Accepted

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

Status: Accepted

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

Status: Accepted

Context:
Кроме `playerId`, контракт не содержит данных игрока.

Decision:
Отдельной таблицы игроков нет. Игрок участвует в рейтинге, когда у него есть строка
`player_scores`: её создаёт первый settlement.

Alternatives:

- Таблица `players` с внешними ключами: данных для неё нет, пришлось бы создавать пустые
  строки, а сама таблица дублировала бы `player_scores`.

Rationale:
Таблица не нужна текущему контракту (§15.3).

Consequences:
API не различает «игрока нет» и «у игрока нет очков»: в обоих случаях `currentPlayer: null`.
Существование `player_id` не проверяется. Профиль игрока, если он понадобится, добавляется
миграцией.

## DEC-011: No external rates service

Status: Accepted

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

Status: Accepted (допущение по вопросу 1 §20)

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

Context:
Конвертация даёт дробные значения: 0.01 BTC × 95000 = 950 USD, 1 THB × 0.031 = 0.031 USD.

Decision:
Очки дробные, 6 знаков после точки (`NUMERIC(20,6)`, до 14 цифр целой части). В API очки —
строки с 6 знаками (`"108.000000"`). Если рассчитанные очки не помещаются в `NUMERIC(20,6)`
(≥ 10^14), событие отклоняется до записи в БД как `SCORE_OUT_OF_RANGE` (постоянная ошибка, DLQ).

Alternatives:

- Целые очки: малые выигрыши в BTC и THB теряли бы точность.
- Больше знаков: не нужно для бизнес-смысла «1 очко за 1 USD».

Rationale:
§7.3 рекомендует 6 знаков. Наименьший выигрыш в BTC (0.00000001 × 95000 = 0.00095 USD)
представим.

Consequences:
Переполнение не доходит до PostgreSQL в виде ошибки драйвера. Граница проверена
unit-тестами: 1052631578.94736842 BTC даёт 99999999999999.999900 очков, на одну единицу
последнего знака больше — `SCORE_OUT_OF_RANGE`.

## DEC-015: ROUND_HALF_UP in one place

Status: Accepted (допущение по вопросу 4 §20)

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

Status: Accepted (допущение по вопросу 5 §20)

Context:
Исходный формат `bet.settled` не содержит идентификатора события, а `betId` им считать
нельзя: у одной ставки несколько событий (§5.1).

Decision:
Используется расширенный контракт §5.1–5.2: `eventId` (UUID), `eventType`
(`bet.settled`/`bet.rollback`, должен совпадать с очередью), `eventVersion`
(целое от 1 до 2^31−1), `occurredAt` (ISO 8601 с часовым поясом). `bet.rollback` несёт только
`eventId`, `eventType`, `eventVersion`, `occurredAt`, `betId`, `playerId`; остальные поля
payload отбрасываются и не перезаписывают данные рассчитанной ставки. Producer также
выставляет `messageId = eventId`, `correlationId` (по умолчанию `eventId`), `traceparent`,
`contentType`, persistent-доставку.

Alternatives:

- Исходный формат и AMQP `messageId` как идентификатор: идемпотентность зависела бы от
  транспорта и от каждого producer'а (§5.1 предлагает обсудить это с работодателем).
- `eventId` как хеш payload: два разных события с одинаковым содержимым слились бы в одно.

Rationale:
Идемпотентность (DEC-001) и порядок (DEC-009) требуют идентификатора и версии события
в самих данных.

Consequences:
Сообщение в исходном формате без `eventType` отклоняется как `EVENT_TYPE_MISMATCH`,
без других полей — как `VALIDATION_FAILED` и попадает в DLQ. Если работодатель требует
строго исходный формат, нужно согласовать источник `eventId` (§5.1).

## DEC-017: Rollback before settlement

Status: Accepted (допущения по вопросам 6 и 8 §20)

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
окажется в DLQ: после появления ставки достаточно повторно опубликовать сообщение из DLQ.
Проверено E2E: rollback неизвестной ставки ждёт settlement и применяется; если ставка так
и не появилась, сообщение в DLQ с `x-retry-attempt` = максимуму попыток и кодом `BET_NOT_FOUND`.

## DEC-018: Players with zero score stay ranked

Status: Accepted (допущение по вопросу 10 §20)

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

## DEC-021: Prisma 7 with raw SQL for critical statements

Status: Accepted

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
(по умолчанию 3) с экспоненциальной задержкой со случайным разбросом (20–500 мс). Каждая
неудачная попытка увеличивает `database_transaction_failures_total{operation, error_code}`
и пишется в лог `warn` с номером попытки. После исчерпания попыток — временная ошибка
сообщения `DATABASE_TRANSACTION_FAILED` (DEC-007). Порядок блокировок во всех обработчиках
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

Context:
§5.3 перечисляет проверки, но не задаёт форматы: версию UUID, вид временной метки,
допустимую запись сумм.

Decision:
Consumer проверяет сообщение до начала транзакции:

1. Тело — JSON-объект, иначе `MALFORMED_MESSAGE`.
2. `eventType` совпадает с типом очереди, иначе `EVENT_TYPE_MISMATCH`.
3. DTO (class-validator, лишние поля отбрасываются), иначе `VALIDATION_FAILED`:
   - `eventId`, `betId`, `playerId` — UUID любой версии RFC 9562;
   - `eventVersion` — целое от 1 до 2147483647 (тип `INTEGER`);
   - `occurredAt`, `settledAt` — ISO 8601 с временем и часовым поясом, календарно корректные
     (`2026-12-10T10:00:00.000Z`);
   - `currency` — три заглавные латинские буквы;
   - `stake` — положительная, `winAmount` — неотрицательная десятичная строка
     `^\d{1,12}(\.\d{1,8})?$` (помещается в `NUMERIC(20,8)`); JSON-числа, знак, экспонента
     и пробелы не принимаются.
4. Валюта есть в конфигурации курсов, иначе `UNSUPPORTED_CURRENCY`.
5. В транзакции: соответствие `playerId` ставке, версия события и допустимость перехода
   (DEC-009, DEC-024).

Alternatives:

- `ValidationPipe` Nest: работает в HTTP-конвейере, а события приходят из AMQP.
- JSON Schema (ajv): второй источник контракта рядом с DTO для Swagger.

Rationale:
DTO — единый источник контракта для валидации и для Swagger (схемы `BetSettledEventDto`,
`BetRollbackEventDto`).

Consequences:
Некорректные сообщения не доходят до БД и не повторяются. Ошибка валидации перечисляет
имена полей и нарушенных правил без значений из payload (DEC-028).

## DEC-024: Business conflicts go to the DLQ

Status: Accepted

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

Alternatives:

- Оконная функция `ROW_NUMBER()` по всей таблице: всегда O(N).
- Загрузка игроков в Node.js и `findIndex()`: запрещено §10.6.
- Кэш ответа: устаревает.

Rationale:
Запросы из §10.3–10.4, проверенные планами; один снимок для двух частей ответа (§10.5).

Consequences:
Стоимость запроса позиции пропорциональна числу игроков выше: на 100 000 игроков — десятки
миллисекунд (Known Limitations в README). Если рейтинг вырастет на порядки, нужен
предрасчёт рангов (периодический или по изменению счёта) либо агрегаты по диапазонам очков.

## DEC-026: HTTP errors and request ID

Status: Accepted

Context:
Формат ошибок API и связь запроса с логами в документации не заданы.

Decision:

- Единый формат ошибки: `{statusCode, error, message, requestId}`. 400 — заголовок
  `X-Player-Id` отсутствует или не UUID; 503 — PostgreSQL недоступен; 500 — прочие ошибки,
  без внутренних деталей (детали — только в логе).
- `X-Request-Id`: принимается входящий, если он соответствует `^[\w.:-]{1,128}$`, иначе
  генерируется UUID. Значение возвращается в заголовке ответа и в теле ошибки и пишется
  в лог как `requestId` и `correlationId`.
- Версионирование через URI (`/api/v1`), Swagger на `/api/docs` (JSON — `/api/docs-json`).
- Аутентификации нет (§17); `X-Player-Id` — идентификатор игрока, а не авторизация.

Alternatives:

- Стандартный формат ошибок Nest без `requestId`.
- RFC 9457 (`application/problem+json`).

Rationale:
По `requestId` клиент и оператор находят запрос в логах.

Consequences:
Позицию любого игрока может запросить любой клиент: для публичного лидерборда это допустимо.

## DEC-027: Health checks and graceful shutdown

Status: Accepted

Context:
§22.5 описывает liveness и readiness, §8.2 — корректное закрытие соединений.

Decision:

- `GET /health/live` — 200, внешние зависимости не проверяются.
- `GET /health/ready` — 200 только если PostgreSQL отвечает на `SELECT 1` за 2 с, есть
  соединение с RabbitMQ, все consumers подписаны и остановка не началась; иначе 503.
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
и 200 после её восстановления.

## DEC-028: Structured logs without secrets

Status: Accepted

Context:
§22.2 задаёт поля и уровни логов, §22.10 — отсутствие секретов в логах.

Decision:
Pino через nestjs-pino, JSON в stdout. Поля:

- всегда: `timestamp` (UTC, ISO 8601), `level` (текстом), `message`, `service`,
  `environment`, `context`;
- HTTP: `requestId` (он же `correlationId`), `req` (`id`, `method`, `url`), `res.statusCode`,
  `durationMs`;
- обработка события: `eventId`, `eventType`, `betId`, `playerId`, `correlationId` (AMQP
  `correlationId`, иначе `messageId`, иначе `eventId`), `traceId` (из `traceparent`),
  `retryAttempt`, `redelivered`, `durationMs`;
- ошибки: `errorCode`, `action` (`retry`/`dead_letter`), `reason`, `errorName`, `errorMessage`.

Уровни:

| Ситуация                                                                                    | Уровень |
| ------------------------------------------------------------------------------------------- | ------- |
| Обработанное событие, дубликат                                                              | `info`  |
| Ожидание settlement (`BET_NOT_FOUND`), конфликт состояния, повтор транзакции, разрыв версий | `warn`  |
| Ошибка инфраструктуры или постоянная ошибка сообщения (с `action: retry` или `dead_letter`) | `error` |
| Процесс не может продолжать работу                                                          | `fatal` |

Идентификаторы события попадают в контекст лога сразу после разбора JSON, до валидации,
и только если это корректные UUID: так и отклонённое событие находится по `eventId`.
Это добавлено после того, как observability-тест показал, что у событий, отклонённых
валидацией валюты, в логе нет `eventId`.

Секреты: заголовки `authorization`, `cookie`, `proxy-authorization`, `set-cookie` скрываются;
учётные данные в строках подключения внутри сообщений ошибок заменяются на `[REDACTED]`;
значения из payload (суммы, произвольные строки) не логируются — только имена полей
и нарушенных правил; конфигурация не логируется.

Alternatives:

- Логгер Nest по умолчанию: текстовый формат.
- winston: медленнее, а §22.1 рекомендует Pino.

Rationale:
Каждую запись можно найти по `eventId`, `betId`, `correlationId` или `requestId`; одна
цепочка повторов сохраняет `correlationId` и `traceId`.

Consequences:
Проверено E2E-тестами: успешная обработка, дубликат, ошибка, цепочка повторов с одним
`correlationId`, `X-Request-Id` в логах HTTP, отсутствие паролей из строк подключения
в логах и метриках.

## DEC-029: Metrics on a separate internal port

Status: Accepted

Context:
§22.10: `/metrics` нельзя открывать публичному интернету.

Decision:
`GET /metrics` обслуживает отдельный HTTP-сервер на `METRICS_PORT` (9464). В Docker Compose
порт не публикуется на хост: его читает только Prometheus во внутренней сети. На порту API
пути `/metrics` нет. Свой Prometheus registry на экземпляр приложения (тесты поднимают
несколько приложений в одном процессе). Метрики — §22.3 и дополнительно:
`http_requests_in_flight`, `app_unhandled_errors_total{source}`, `app_shutdown_in_progress`,
`app_ready`, `app_dependency_up{dependency}`, `database_pool_connections{state}`,
`database_pool_max_connections`, `database_connection_errors_total`,
`rabbitmq_errors_total{kind}` и стандартные метрики Node.js (CPU, память, heap, event loop
lag). Labels только с ограниченным набором значений: тип события, код ошибки, исход,
HTTP-статус. Серии с известными значениями labels создаются с нулём при старте: `rate()`
и алерты видят их до первого события. Бизнес-счётчики очков увеличиваются только после COMMIT.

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

Context:
§22.1, §22.6–22.10: Prometheus, Grafana, Alertmanager, экспортеры PostgreSQL и RabbitMQ;
пороги — стартовые и демонстрационные.

Decision:

- RabbitMQ — встроенный plugin `rabbitmq_prometheus`, путь `/metrics/per-object` (метрики по
  каждой очереди). PostgreSQL — postgres_exporter под отдельной ролью `postgres_exporter`
  с правами `pg_monitor`; ожидания блокировок считает дополнительный запрос
  (`--extend.query-path`), потому что встроенные коллекторы считают только взятые блокировки.
- 18 правил в `docker/prometheus/alerts.yml`, покрытых `promtool test rules`. Решения
  в правилах:
  - `PostgresDown` и `RabbitMQDown` срабатывают и по экспортеру/брокеру, и по
    `app_dependency_up` — недоступность с точки зрения приложения видна, даже если экспортер
    исправен;
  - `BET_NOT_FOUND` исключён из `EventProcessingErrorsHigh`: это штатное ожидание
    settlement, а не ошибка; если ставка не появится, сработает `DLQMessagesDetected`;
  - `DiskSpaceLow` считается по `rabbitmq_disk_space_available_bytes` относительно
    `disk_free_limit` брокера (1 ГБ): в окружении нет node_exporter, а тома PostgreSQL
    и RabbitMQ лежат на одном Docker-хосте;
  - `DatabasePoolExhausted` — есть ожидающие клиенты и пул заполнен до максимума дольше минуты.
- Alertmanager: маршруты по severity — `critical` (`group_wait` 10 с, повтор раз в час),
  `warning` (30 с, повтор раз в 4 часа), `info` — только в интерфейсе, без уведомлений;
  группировка по `alertname`, `severity`, `service`; inhibit rules подавляют вторичные
  алерты при `ApplicationDown`, `PostgresDown`, `RabbitMQDown` и warning при critical того же
  алерта. Адрес webhook не хранится в конфиге: Docker Compose записывает `ALERT_WEBHOOK_URL`
  в файл, который читает `url_file`. Демонстрационный получатель `alert-receiver` пишет
  уведомления в свой лог.
- Grafana: один provisioned-дашборд с разделами §22.9 и строкой Alerts (активные алерты);
  алерты Grafana не используются — правила живут в Prometheus.

Alternatives:

- Отдельный rabbitmq_exporter: plugin встроен в брокер и поддерживается его командой.
- Алерты Grafana вместо Prometheus: §22.1 предлагает Alertmanager.

Rationale:
Правила используют фактически собранные серии; каждое правило проверено unit-тестом promtool,
маршрутизация — `amtool config routes test`.

Consequences:
Пороги демонстрационные и требуют подбора под нагрузку. Проверено вручную на Docker Compose:
остановка PostgreSQL и RabbitMQ даёт `PostgresDown`/`RabbitMQDown` → маршрут
`critical-notifications` → уведомление в `alert-receiver`, после восстановления — resolved;
сообщения в DLQ дают `DLQMessagesDetected` → `warning-notifications`.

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
  строки до сигнала теста. Удержание блокировки и `pg_blocking_pids` доказывают, что вторая
  транзакция действительно ждала блокировку, а не выполнилась позже по времени.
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
проверки баланса при `DEBIT` или атомарного upsert соответствующие тесты падают.

## DEC-034: Producer CLI and seed script

Status: Accepted

Context:
§1 требует собственный Producer тестовых событий; §17 допускает seed-скрипты.

Decision:
`BetEventProducer` — часть модуля `events`: строит события (недостающие поля заполняются
UUID, версией и текущим временем), публикует в `bet.events` с publisher confirm,
`messageId = eventId`, `traceparent`. Payload не валидирует: так можно отправить заведомо
некорректное событие и проверить DLQ. CLI-скрипты используют тот же Producer:
`publish:settled` (валюта, суммы, игрок, ставка, версия, `--count`, `--repeat` для
повторной доставки, `--payload` для произвольного JSON), `publish:rollback`,
`seed` (`rabbitmq` — события полным путём через брокер; `database` — массовая вставка
согласованных данных для проверки планов запросов). Опубликованные события печатаются
в stdout как JSON, логи CLI идут в stderr и по умолчанию — только `warn` и выше, поэтому
вывод можно передать другой программе. Ошибка, в том числе неизвестная опция или опция
без значения, печатается в stderr одной строкой `Error: …` с кодом выхода 1; ошибки
разбора аргументов — до подключения к RabbitMQ и PostgreSQL.

`seed --mode database` пишет в таблицы напрямую в обход обработчиков, поэтому отказывается
работать при `NODE_ENV=production`; образ приложения запускается с этим значением, и в
контейнере режим включается явно (`-e NODE_ENV=development`).

Alternatives:

- RabbitMQ management UI для публикации: нет publisher confirm и вспомогательных полей.
- SQL-скрипт для массовых данных: дублировал бы правила согласованности таблиц.

Rationale:
Тесты, CLI и ручная проверка используют один и тот же код публикации.

Consequences:
Producer входит в приложение, но публичного API для публикации нет — только CLI и тесты.

## DEC-035: Continuous Integration

Status: Accepted

Context:
§16 (этап 8): GitHub Actions CI.

Decision:
Workflow `.github/workflows/ci.yml`:

- `quality`: `npm ci`, проверка форматирования, ESLint, typecheck, сборка, unit-тесты;
- `integration-e2e`: PostgreSQL и RabbitMQ как service containers с теми же именами БД
  и пользователей, что в `.env.test`; миграции; integration- и E2E-тесты;
- `monitoring`: `promtool check config`, `promtool test rules`, `amtool check-config`
  и проверка маршрутизации алертов (инструменты берутся из образов `docker-compose.yml`,
  поэтому версии совпадают с локальным стеком);
- `docker`: сборка образов `runtime` и `migrator` из `Dockerfile`.

Alternatives:

- Поднимать Docker Compose в CI: медленнее, а service containers GitHub Actions дают те же
  образы с health checks.

Rationale:
Каждый push проверяет код, бизнес-сценарии на реальной инфраструктуре, конфигурацию
мониторинга и то, что образы собираются.

Consequences:
Workflow рассчитан на репозиторий, корнем которого является этот проект.
