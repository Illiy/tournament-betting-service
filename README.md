# Tournament Betting Service

Сервис турнира на ставках. Получает из RabbitMQ события `bet.settled` и `bet.rollback`,
начисляет игрокам 1 очко за каждый 1 USD выигрыша (суммы конвертируются по курсам из
конфигурации), отменяет начисление при rollback и отдаёт REST API лидерборда: топ-100
и позицию игрока из заголовка `X-Player-Id`.

Модульный монолит на NestJS: PostgreSQL — источник истины, RabbitMQ — доставка событий.
Повторная доставка, конкурентная обработка и сбои между RabbitMQ и PostgreSQL не дают
повторного или частичного бизнес-эффекта.

Документы репозитория:

- `README.md` — этот файл: запуск, контракты, API, тесты;
- [`AGENTS.md`](AGENTS.md) — правила для разработчиков и AI coding agents;
- [`DECISIONS.md`](DECISIONS.md) — принятые решения, допущения по открытым вопросам
  и их обоснование.

## Быстрый старт

Нужны Docker и Docker Compose v2. Первая сборка образа занимает несколько минут.

```bash
docker compose up --build -d
```

Опубликовать тестовое событие и посмотреть рейтинг:

```bash
docker compose exec app node dist/scripts/publish-settled.js --currency EUR --win 100.00 2>/dev/null
```

```bash
curl -H 'X-Player-Id: <playerId из вывода команды>' http://localhost:3000/api/v1/leaderboard
```

| Адрес                                    | Что там                                                           |
| ---------------------------------------- | ----------------------------------------------------------------- |
| http://localhost:3000/api/v1/leaderboard | Leaderboard API                                                   |
| http://localhost:3000/api/docs           | Swagger UI (JSON: `/api/docs-json`)                               |
| http://localhost:3000/health/ready       | Readiness                                                         |
| http://localhost:15672                   | RabbitMQ management UI (`tournament` / `tournament`)              |
| http://localhost:3001                    | Grafana, дашборд «Tournament Betting Service» (`admin` / `admin`) |
| http://localhost:9090                    | Prometheus                                                        |
| http://localhost:9093                    | Alertmanager                                                      |

## Содержание

1. [Project Overview](#1-project-overview)
2. [Architecture Overview](#2-architecture-overview)
3. [Technology Stack](#3-technology-stack)
4. [Business Rules](#4-business-rules)
5. [Event Contracts](#5-event-contracts)
6. [Database Schema](#6-database-schema)
7. [RabbitMQ Topology](#7-rabbitmq-topology)
8. [API Documentation](#8-api-documentation)
9. [Environment Variables](#9-environment-variables)
10. [Local Development](#10-local-development)
11. [Database Migrations](#11-database-migrations)
12. [Running Tests](#12-running-tests)
13. [Publishing Test Events](#13-publishing-test-events)
14. [Example Requests and Responses](#14-example-requests-and-responses)
15. [Error Handling](#15-error-handling)
16. [Known Limitations](#16-known-limitations)

## 1. Project Overview

Что делает сервис:

1. Обрабатывает событие `bet.settled`: конвертирует `winAmount` в USD по курсу из
   `CURRENCY_RATES_USD` и начисляет 1 очко за 1 USD.
2. Обрабатывает событие `bet.rollback`: списывает ровно те очки, что были начислены за
   ставку, по сохранённому при settlement значению, без пересчёта по текущему курсу.
3. Отдаёт `GET /api/v1/leaderboard`: топ-100 игроков и позицию игрока из `X-Player-Id`.
4. Содержит собственный Producer тестовых событий (`npm run publish:settled`,
   `npm run publish:rollback`, `npm run seed`).

Гарантии:

- **At-least-once доставка, effectively-once бизнес-эффект.** Каждое событие имеет
  `eventId`; регистрация события в inbox `processed_events` и все бизнес-изменения
  выполняются в одной транзакции PostgreSQL. Повторная доставка распознаётся по уникальному
  ключу и не меняет данные.
- **ACK только после COMMIT.** Если транзакция не зафиксирована, сообщение не
  подтверждается: временная ошибка уходит на ограниченный retry, постоянная — в DLQ.
- **Конкурентная обработка безопасна.** Уникальные ограничения, блокировка строки ставки
  (`SELECT … FOR UPDATE`) и атомарные SQL-обновления счёта; deadlock и serialization failure
  повторяются всей транзакцией.
- **Точные вычисления.** `NUMERIC` в PostgreSQL и decimal.js в коде; денежные значения
  передаются строками; округление `ROUND_HALF_UP` до 6 знаков — в одном месте.
- **Аудируемость.** Журнал `score_ledger` только дополняется: rollback добавляет
  компенсирующую запись `DEBIT`, начисление `CREDIT` остаётся.
- **Диагностируемость.** Структурированные JSON-логи с `eventId`, `betId`, `playerId`,
  `correlationId`; метрики Prometheus; дашборд Grafana; алерты Alertmanager; health checks.

## 2. Architecture Overview

### Компоненты

```text
┌────────────────────────────────┐
│ Producer (BetEventProducer)    │
│ CLI-скрипты и тесты            │
└───────────────┬────────────────┘
                │ publish: persistent, publisher confirm,
                │ messageId = eventId, traceparent
                ▼
┌────────────────────────────────────────────────────────────┐
│ RabbitMQ                                                   │
│ bet.events (topic)                                         │
│   bet.settled  → bet.settled.queue                         │
│   bet.rollback → bet.rollback.queue                        │
│ bet.events.retry (direct) → bet.<type>.retry.queue         │
│   по истечении TTL — обратно в bet.events                  │
│ bet.events.dlx (fanout) → bet.events.dlq                   │
└───────────────┬────────────────────────────────────────────┘
                │ manual ACK после COMMIT, prefetch 10
                ▼
┌────────────────────────────────────────────────────────────┐
│ NestJS (один процесс)                                      │
│                                                            │
│ events       Consumer → разбор и валидация → Handler       │
│                ↓ TransactionRunner: одна транзакция        │
│ bets         processed_events → bets (FOR UPDATE)          │
│              → scoring → score_ledger → player_scores      │
│                                                            │
│ leaderboard  GET /api/v1/leaderboard                       │
│ health       GET /health/live, /health/ready               │
│ metrics      GET /metrics (внутренний порт 9464)           │
└───────────────┬────────────────────────────────────────────┘
                │
                ▼
         ┌────────────┐
         │ PostgreSQL │
         └────────────┘
```

Мониторинг:

```text
app :9464/metrics ─────────────────┐
RabbitMQ :15692/metrics/per-object ├─→ Prometheus ─→ Alertmanager ─→ alert-receiver (webhook)
postgres_exporter :9187 ───────────┘        │
                                            └─→ Grafana
```

### Модули

| Модуль                    | Каталог                       | Ответственность                                                                                                             |
| ------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `bets`                    | `src/modules/bets`            | Состояние ставок и правила переходов, `BetsService` (settle, rollback), репозитории `bets`, `score_ledger`, `player_scores` |
| `scoring`                 | `src/modules/scoring`         | `CurrencyConverterService` (курсы), `ScoringService` (расчёт и округление очков)                                            |
| `events`                  | `src/modules/events`          | DTO событий, Producer, Consumers, Handlers (транзакции), inbox `processed_events`                                           |
| `leaderboard`             | `src/modules/leaderboard`     | REST API и SQL-запросы рейтинга                                                                                             |
| `infrastructure/database` | `src/infrastructure/database` | Prisma, пул соединений, `TransactionRunner`, классификация ошибок, миграции                                                 |
| `infrastructure/rabbitmq` | `src/infrastructure/rabbitmq` | Подключение, топология, публикация с confirms, consumers, retry                                                             |
| `infrastructure/logger`   | `src/infrastructure/logger`   | Pino: формат логов, request ID                                                                                              |
| `infrastructure/metrics`  | `src/infrastructure/metrics`  | Метрики Prometheus и сервер `/metrics`                                                                                      |
| `health`                  | `src/health`                  | Liveness и readiness                                                                                                        |
| `config`                  | `src/config`                  | Загрузка и проверка конфигурации, курсы валют                                                                               |
| `common`                  | `src/common`                  | Коды ошибок и исключения, фильтр ошибок HTTP, pipes, interceptors, утилиты                                                  |

Бизнес-правил в consumers нет: consumer разбирает и проверяет сообщение, передаёт его
обработчику и по результату решает судьбу сообщения (ACK, retry, DLQ).

### Поток settlement

1. Consumer получает сообщение из `bet.settled.queue`, разбирает JSON и проверяет событие
   (структура, форматы, поддерживаемая валюта).
2. В одной транзакции READ COMMITTED:
   1. `INSERT INTO processed_events … ON CONFLICT DO NOTHING RETURNING` — если строка не
      вернулась, событие уже обработано: транзакция завершается без изменений;
   2. `INSERT INTO bets … status = PENDING … ON CONFLICT (bet_id) DO NOTHING`, затем
      `SELECT … FOR UPDATE` — строка ставки заблокирована до конца транзакции;
   3. проверка перехода: ставка новая (`PENDING`), иначе бизнес-конфликт;
   4. расчёт очков (`ScoringService`);
   5. `UPDATE bets SET status = SETTLED`, применённый курс, начисленные очки;
   6. `INSERT INTO score_ledger` — `CREDIT`;
   7. атомарный upsert `player_scores.total_score = total_score + amount`.
3. После COMMIT — ACK.

### Поток rollback

1. Consumer получает сообщение из `bet.rollback.queue` и проверяет его.
2. В одной транзакции: регистрация `eventId` → `SELECT … FOR UPDATE` ставки → проверки
   (ставка есть, `playerId` совпадает, версия события новее, статус `SETTLED`) → `DEBIT` на
   сохранённое `score_awarded` → `UPDATE player_scores … WHERE total_score >= amount` →
   статус `ROLLED_BACK`.
3. После COMMIT — ACK. Ставки ещё нет — ограниченный retry: rollback дождётся settlement
   или уйдёт в DLQ.

Порядок блокировок во всех обработчиках одинаков: `processed_events` → строка ставки →
строка счёта игрока.

### Что происходит при сбое

| Момент сбоя          | PostgreSQL          | RabbitMQ                                             | Итог                      |
| -------------------- | ------------------- | ---------------------------------------------------- | ------------------------- |
| До начала транзакции | Изменений нет       | Сообщение не подтверждено, будет доставлено повторно | Эффект не потерян         |
| Внутри транзакции    | Всё откатывается    | Retry или DLQ по типу ошибки                         | Нет частичного начисления |
| После COMMIT, до ACK | Изменения сохранены | Повторная доставка                                   | Inbox распознаёт дубликат |
| После ACK            | Изменения сохранены | Сообщение подтверждено                               | Обработано                |

### Наблюдаемость

- **Логи**: JSON в stdout (Pino) с `timestamp`, `level`, `service`, `environment`,
  `context`; для событий — `eventId`, `eventType`, `betId`, `playerId`, `correlationId`,
  `traceId`, `retryAttempt`, `durationMs`, `errorCode`; для HTTP — `requestId`.
- **Метрики**: `GET /metrics` на внутреннем порту 9464 (в Docker Compose не публикуется на
  хост): события, retry, DLQ, длительность обработки, HTTP API, транзакции, пул соединений,
  доступность зависимостей, метрики Node.js.
- **Prometheus** собирает приложение, RabbitMQ (`rabbitmq_prometheus`) и PostgreSQL
  (postgres_exporter); 18 правил алертов (`docker/prometheus/alerts.yml`).
- **Alertmanager** маршрутизирует по severity: `critical` и `warning` — в webhook
  (демонстрационный получатель `alert-receiver`), `info` — только в интерфейсе.
- **Grafana**: дашборд «Tournament Betting Service» с разделами Application health, RabbitMQ,
  Event processing, PostgreSQL, Leaderboard API, Business overview и Alerts.

Решения и их обоснование — в [DECISIONS.md](DECISIONS.md) (DEC-028 — DEC-031).

### Структура каталогов

```text
tournament-betting/
├── src/
│   ├── main.ts, app.module.ts
│   ├── config/                  # configuration.ts, validation.schema.ts, currency-rates.config.ts
│   ├── common/                  # decorators, exceptions, filters, interceptors, pipes, utils
│   ├── infrastructure/
│   │   ├── database/            # PrismaService, TransactionRunner, ошибки БД, migrations/
│   │   ├── rabbitmq/            # подключение, топология, константы
│   │   ├── logger/              # Pino
│   │   └── metrics/             # метрики и сервер /metrics
│   ├── modules/
│   │   ├── bets/                # BetsService, репозитории, entities (переходы), enums
│   │   ├── scoring/             # ScoringService, CurrencyConverterService
│   │   ├── events/              # consumers, handlers, producers, dto, interfaces
│   │   └── leaderboard/         # controller, service, repository, dto
│   └── health/
├── prisma/schema.prisma
├── scripts/                     # publish-settled.ts, publish-rollback.ts, seed.ts
├── test/
│   ├── unit/                    # без внешней инфраструктуры
│   ├── integration/             # реальный PostgreSQL
│   ├── e2e/                     # Producer → RabbitMQ → Consumer → PostgreSQL → API
│   └── support/                 # окружение, failpoints, TCP-прокси, чтение логов
├── docker/                      # init PostgreSQL, RabbitMQ, Prometheus, Alertmanager, Grafana
├── .github/workflows/ci.yml
├── docker-compose.yml, Dockerfile
├── .env.example, .env.test
└── README.md, AGENTS.md, DECISIONS.md
```

## 3. Technology Stack

| Компонент             | Технология                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| Runtime               | Node.js 22 LTS (22.12+; образ `node:22.24.0-alpine3.25`)                                       |
| Язык                  | TypeScript 6.0.3, strict                                                                       |
| Backend framework     | NestJS 11.2.12 (почему не 12 — DEC-019)                                                        |
| Database              | PostgreSQL 18.7                                                                                |
| ORM                   | Prisma 7.10.1, driver adapter `@prisma/adapter-pg`, `pg` 8.23.1                                |
| Message broker        | RabbitMQ 4.3.8 (management и prometheus plugins); amqplib 2.4.3, amqp-connection-manager 5.0.1 |
| Validation            | class-validator 0.15.1, class-transformer 0.5.1                                                |
| Configuration         | @nestjs/config 4.0.4 + Joi 18.3.2                                                              |
| Decimal arithmetic    | decimal.js 10.6.0                                                                              |
| Logging               | Pino 10.4.0, nestjs-pino 5.3.2                                                                 |
| Metrics               | @prometheus-io/client 0.16.1                                                                   |
| API documentation     | @nestjs/swagger 11.4.8 (OpenAPI)                                                               |
| Tests                 | Jest 30.5.2, ts-jest 29.4.15, Supertest 7.3.2                                                  |
| Lint и форматирование | ESLint 10.16.0 + typescript-eslint 8.75.0, Prettier 3.10.2                                     |
| Monitoring            | Prometheus 3.16.0, Alertmanager 0.35.1, Grafana 13.3.3, postgres_exporter 0.21.1               |
| Infrastructure        | Docker Compose                                                                                 |
| CI                    | GitHub Actions                                                                                 |

Версии зависимостей закреплены точно в `package.json` и `package-lock.json`, образы Docker —
явными тегами.

## 4. Business Rules

**Расчёт очков** (`ScoringService`):

```text
score = winAmount × exchangeRateUsd
```

`exchangeRateUsd` — сколько USD стоит одна единица валюты события (`CURRENCY_RATES_USD`).
Вычисление точное (decimal.js, 64 значащие цифры), затем один раз округляется
`ROUND_HALF_UP` до 6 знаков после точки.

| Валюта | `winAmount` | Курс  | Очки                       |
| ------ | ----------- | ----- | -------------------------- |
| USD    | 100.00      | 1     | 100.000000                 |
| EUR    | 100.00      | 1.08  | 108.000000                 |
| THB    | 1000.00     | 0.031 | 31.000000                  |
| BTC    | 0.01        | 95000 | 950.000000                 |
| USD    | 0.0000025   | 1     | 0.000003 (`ROUND_HALF_UP`) |

Курсы в таблице — значения из `.env.example`, а не рыночные.

**Правила:**

- `winAmount` используется так, как его передал источник: `stake` из него не вычитается
  (DEC-012). Ноль допустим — начисляется 0 очков (DEC-013); отрицательные значения
  отклоняются.
- `stake` — строго больше нуля.
- Неизвестная валюта не получает курс по умолчанию: событие отклоняется в DLQ.
- При settlement в `bets` сохраняются применённый курс и начисленные очки; rollback
  списывает сохранённое значение — изменение курсов после settlement на него не влияет.
- Курс USD обязан быть равен 1; курсы проверяются при старте, с некорректной конфигурацией
  приложение не запускается.
- Очки хранятся с 6 знаками (`NUMERIC(20,6)`); результат, который туда не помещается
  (≥ 10^14), отклоняется как `SCORE_OUT_OF_RANGE`.

**Состояния ставки:**

```text
(нет ставки) ──bet.settled──▶ PENDING ──(та же транзакция)──▶ SETTLED ──bet.rollback──▶ ROLLED_BACK
```

`PENDING` существует только внутри транзакции settlement и снаружи не виден.

| Ситуация                                             | Результат                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------- |
| Повтор события с тем же `eventId`                    | Дубликат: ACK без изменений                                         |
| Settlement уже рассчитанной ставки с новым `eventId` | Бизнес-конфликт, без повторного начисления, в DLQ                   |
| Rollback рассчитанной ставки                         | `DEBIT` сохранённых очков, статус `ROLLED_BACK`                     |
| Rollback с новым `eventId` для уже отменённой ставки | Бизнес-конфликт, без повторного списания, в DLQ                     |
| Rollback ещё не рассчитанной ставки                  | Ограниченный retry; ставка появилась — rollback применён, нет — DLQ |
| `playerId` события не совпадает со ставкой           | `PLAYER_MISMATCH`, в DLQ                                            |
| Версия события не новее применённой                  | `STALE_EVENT_VERSION`, в DLQ                                        |
| Пропуск версий (settlement v1 → rollback v3)         | Применяется, в лог пишется предупреждение                           |

**Рейтинг:**

- Сортировка: очки по убыванию, при равенстве — UUID игрока по возрастанию; место
  уникально (DEC-008).
- Игрок участвует в рейтинге, пока у него есть строка в `player_scores` — в том числе
  с нулём после отмены ставки (DEC-018). `currentPlayer: null` — у игрока не было ни одного
  settlement.

Все допущения по открытым вопросам §20 технической документации — в
[DECISIONS.md, часть 2](DECISIONS.md#часть-2-открытые-вопросы-20).

## 5. Event Contracts

Используется расширенный контракт технической документации (§5.1–5.2, DEC-016). Денежные
значения — строки, не числа.

### `bet.settled`

```json
{
  "eventId": "f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e",
  "eventType": "bet.settled",
  "eventVersion": 1,
  "occurredAt": "2026-12-10T10:00:01.000Z",
  "betId": "8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01",
  "playerId": "550e8400-e29b-41d4-a716-446655440000",
  "currency": "EUR",
  "stake": "50.00",
  "winAmount": "120.50",
  "settledAt": "2026-12-10T10:00:00.000Z"
}
```

| Поле           | Тип     | Правило                                                          |
| -------------- | ------- | ---------------------------------------------------------------- |
| `eventId`      | string  | UUID (любой версии); идентификатор события, ключ идемпотентности |
| `eventType`    | string  | Ровно `bet.settled` (и совпадает с очередью)                     |
| `eventVersion` | integer | 1 … 2147483647; версия события в рамках ставки                   |
| `occurredAt`   | string  | ISO 8601 с временем и часовым поясом                             |
| `betId`        | string  | UUID                                                             |
| `playerId`     | string  | UUID                                                             |
| `currency`     | string  | Три заглавные буквы; валюта есть в `CURRENCY_RATES_USD`          |
| `stake`        | string  | Десятичная строка > 0: до 12 цифр целой части и до 8 после точки |
| `winAmount`    | string  | Десятичная строка ≥ 0, тот же формат                             |
| `settledAt`    | string  | ISO 8601 с временем и часовым поясом                             |

### `bet.rollback`

```json
{
  "eventId": "9c31b7e3-56d0-4db6-9a20-6a8bdb9a0021",
  "eventType": "bet.rollback",
  "eventVersion": 2,
  "occurredAt": "2026-12-10T10:05:00.000Z",
  "betId": "8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01",
  "playerId": "550e8400-e29b-41d4-a716-446655440000"
}
```

| Поле           | Тип     | Правило                                         |
| -------------- | ------- | ----------------------------------------------- |
| `eventId`      | string  | UUID; ключ идемпотентности                      |
| `eventType`    | string  | Ровно `bet.rollback`                            |
| `eventVersion` | integer | Больше версии settlement этой ставки (обычно 2) |
| `occurredAt`   | string  | ISO 8601 с временем и часовым поясом            |
| `betId`        | string  | UUID рассчитанной ставки                        |
| `playerId`     | string  | UUID; должен совпадать с игроком ставки         |

Другие поля payload отбрасываются: данные для компенсации берутся из ставки, сохранённой
при settlement. Схемы обоих событий есть в Swagger (`BetSettledEventDto`,
`BetRollbackEventDto`).

### Сообщение AMQP

| Свойство                | Значение                                                                |
| ----------------------- | ----------------------------------------------------------------------- |
| Exchange / routing key  | `bet.events` / `bet.settled` или `bet.rollback`                         |
| `content_type`          | `application/json`                                                      |
| `delivery_mode`         | 2 (persistent)                                                          |
| `message_id`            | `eventId`                                                               |
| `correlation_id`        | идентификатор цепочки обработки; Producer по умолчанию ставит `eventId` |
| заголовок `traceparent` | W3C Trace Context; `traceId` из него попадает в логи consumer'а         |

Заголовки, которые сервис добавляет при повторе: `x-retry-attempt` (номер попытки) и
`x-last-error-code` (код ошибки, из-за которой сообщение ушло на повтор).

## 6. Database Schema

Схема — `prisma/schema.prisma`, миграции — `src/infrastructure/database/migrations`.

### `bets` — состояние ставки

| Колонка                    | Тип              | Описание                                      |
| -------------------------- | ---------------- | --------------------------------------------- |
| `bet_id`                   | `UUID` PK        | Идентификатор ставки                          |
| `player_id`                | `UUID`           | Игрок                                         |
| `currency`                 | `VARCHAR(3)`     | Валюта, `CHECK (currency ~ '^[A-Z]{3}$')`     |
| `stake`                    | `NUMERIC(20,8)`  | Сумма ставки, `>= 0`                          |
| `win_amount`               | `NUMERIC(20,8)`  | Выигрыш, `>= 0`                               |
| `exchange_rate_usd`        | `NUMERIC(20,10)` | Курс, применённый при settlement, `> 0`       |
| `score_awarded`            | `NUMERIC(20,6)`  | Начисленные очки, `>= 0`                      |
| `status`                   | `bet_status`     | `PENDING`, `SETTLED`, `ROLLED_BACK`           |
| `event_version`            | `INTEGER`        | Версия последнего применённого события, `> 0` |
| `settled_at`               | `TIMESTAMPTZ`    | Время расчёта из события                      |
| `created_at`, `updated_at` | `TIMESTAMPTZ`    | Служебные отметки                             |

`CHECK`: у ставки не в статусе `PENDING` обязательны `exchange_rate_usd`, `score_awarded`,
`settled_at`. Индекс `idx_bets_player_id`.

### `score_ledger` — журнал начислений и списаний (append-only)

| Колонка      | Тип                                    | Описание                                                  |
| ------------ | -------------------------------------- | --------------------------------------------------------- |
| `id`         | `UUID` PK                              | `gen_random_uuid()`                                       |
| `player_id`  | `UUID`                                 | Игрок                                                     |
| `bet_id`     | `UUID` FK → `bets`                     | Ставка                                                    |
| `event_id`   | `UUID` UNIQUE, FK → `processed_events` | Событие, создавшее запись                                 |
| `type`       | `ledger_entry_type`                    | `CREDIT` или `DEBIT`                                      |
| `amount`     | `NUMERIC(20,6)`                        | Положительная величина, `>= 0`; направление задаёт `type` |
| `created_at` | `TIMESTAMPTZ`                          | Время записи                                              |

`UNIQUE (bet_id, type)` — одно начисление и одно списание на ставку. Индекс
`idx_score_ledger_player_history (player_id, created_at)`. Внешние ключи —
`ON DELETE RESTRICT ON UPDATE RESTRICT`.

### `player_scores` — текущие очки для рейтинга

| Колонка       | Тип             | Описание                                           |
| ------------- | --------------- | -------------------------------------------------- |
| `player_id`   | `UUID` PK       | Игрок                                              |
| `total_score` | `NUMERIC(20,6)` | Сумма `CREDIT − DEBIT`, `CHECK (total_score >= 0)` |
| `updated_at`  | `TIMESTAMPTZ`   | Последнее изменение                                |

Индекс `idx_player_scores_leaderboard (total_score DESC, player_id ASC)` — для топа и подсчёта
позиции.

### `processed_events` — inbox

| Колонка        | Тип           | Описание                                                   |
| -------------- | ------------- | ---------------------------------------------------------- |
| `event_id`     | `UUID` PK     | Идентификатор события, бизнес-эффект которого зафиксирован |
| `event_type`   | `VARCHAR(50)` | `bet.settled` или `bet.rollback`                           |
| `processed_at` | `TIMESTAMPTZ` | Время обработки                                            |

Строка появляется в той же транзакции, что и бизнес-изменения; при откате транзакции её нет.

## 7. RabbitMQ Topology

Топология объявляется приложением при каждом подключении к брокеру (операции идемпотентны,
`src/infrastructure/rabbitmq/rabbitmq.topology.ts`).

| Объект                     | Тип                            | Параметры                                         | Привязка                            |
| -------------------------- | ------------------------------ | ------------------------------------------------- | ----------------------------------- |
| `bet.events`               | exchange `topic`               | durable                                           | —                                   |
| `bet.settled.queue`        | queue (classic)                | durable, `x-dead-letter-exchange: bet.events.dlx` | `bet.events` / `bet.settled`        |
| `bet.rollback.queue`       | queue (classic)                | durable, `x-dead-letter-exchange: bet.events.dlx` | `bet.events` / `bet.rollback`       |
| `bet.events.retry`         | exchange `direct`              | durable                                           | —                                   |
| `bet.settled.retry.queue`  | queue (classic), без consumers | durable, `x-dead-letter-exchange: bet.events`     | `bet.events.retry` / `bet.settled`  |
| `bet.rollback.retry.queue` | queue (classic), без consumers | durable, `x-dead-letter-exchange: bet.events`     | `bet.events.retry` / `bet.rollback` |
| `bet.events.dlx`           | exchange `fanout`              | durable                                           | —                                   |
| `bet.events.dlq`           | queue (classic)                | durable                                           | `bet.events.dlx`                    |

```text
bet.events (topic)
  ├── bet.settled  → bet.settled.queue
  └── bet.rollback → bet.rollback.queue

временная ошибка
  → копия в bet.events.retry с TTL = RABBITMQ_RETRY_DELAY_MS → bet.<type>.retry.queue
  → по истечении TTL → bet.events → исходная очередь

постоянная ошибка, бизнес-конфликт или исчерпанные попытки
  → reject без requeue → bet.events.dlx → bet.events.dlq
```

Надёжность доставки:

- durable exchanges и очереди, persistent-сообщения, publisher confirms;
- manual ACK после COMMIT; prefetch `RABBITMQ_PREFETCH` (10) на consumer;
- повтор: копия публикуется в retry exchange и подтверждается брокером, только потом
  подтверждается оригинал; если копия не опубликована, оригинал возвращается в очередь
  через 1 с;
- не больше `RABBITMQ_MAX_RETRIES` повторов (по умолчанию 5 с задержкой 10 с), затем DLQ;
- переподключение каждые 2 с с восстановлением топологии и подписок;
- при остановке consumers отменяются, начатая обработка завершается, неподтверждённые
  сообщения брокер доставит повторно.

## 8. API Documentation

Swagger UI: http://localhost:3000/api/docs, OpenAPI JSON: http://localhost:3000/api/docs-json.

### `GET /api/v1/leaderboard`

|                          |                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Заголовок `X-Player-Id`  | Обязателен, UUID игрока, для которого вычисляется позиция                                                   |
| Заголовок `X-Request-Id` | Необязателен; принимается, если соответствует `^[\w.:-]{1,128}$`, иначе генерируется. Возвращается в ответе |
| 200                      | `{ top, currentPlayer }`                                                                                    |
| 400                      | `X-Player-Id` отсутствует или не UUID                                                                       |
| 503                      | PostgreSQL недоступен                                                                                       |
| 500                      | Внутренняя ошибка (без подробностей)                                                                        |

Ответ 200:

| Поле                     | Тип            | Описание                                                              |
| ------------------------ | -------------- | --------------------------------------------------------------------- |
| `top`                    | array          | До 100 игроков: очки по убыванию, при равенстве — UUID по возрастанию |
| `top[].rank`             | integer        | Место, начиная с 1                                                    |
| `top[].playerId`         | string         | UUID игрока                                                           |
| `top[].score`            | string         | Очки, 6 знаков после точки                                            |
| `currentPlayer`          | object \| null | Игрок из `X-Player-Id`; `null`, если у него нет строки в рейтинге     |
| `currentPlayer.playerId` | string         | UUID                                                                  |
| `currentPlayer.rank`     | integer        | Место среди всех игроков                                              |
| `currentPlayer.score`    | string         | Очки                                                                  |

Обе части ответа читаются в одной read-only транзакции `REPEATABLE READ` и отражают один
снимок данных.

Ошибка:

```json
{
  "statusCode": 400,
  "error": "Bad Request",
  "message": "X-Player-Id header must be a UUID",
  "requestId": "f0c8b7c2-1a52-4bd8-9c2b-7d3e3b8a1c55"
}
```

### Служебные endpoints

| Endpoint            | Порт | Назначение                                                                                                                                                             |
| ------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health/live`  | 3000 | Процесс жив: `{"status":"ok"}`; зависимости не проверяются                                                                                                             |
| `GET /health/ready` | 3000 | 200, если PostgreSQL отвечает, RabbitMQ подключён, consumers подписаны и остановка не идёт; иначе 503. Ответ: `{"status","checks":{"database","rabbitmq","shutdown"}}` |
| `GET /metrics`      | 9464 | Метрики Prometheus. В Docker Compose порт не публикуется на хост: его читает только Prometheus во внутренней сети. На порту API `/metrics` нет                         |

Аутентификации у API нет: `X-Player-Id` — идентификатор игрока, а не авторизация (DEC-026).

## 9. Environment Variables

Конфигурация проверяется при старте (Joi): с некорректными значениями приложение не
запускается. Локально значения читаются из `.env` (`cp .env.example .env`), в тестах —
из `.env.test`; заданные переменные окружения имеют приоритет над файлом.

### Приложение

| Переменная                         | По умолчанию         | Описание                                                                                                                                          |
| ---------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                         | `development`        | `development`, `production` или `test`                                                                                                            |
| `SERVICE_NAME`                     | `tournament-betting` | Поле `service` в логах                                                                                                                            |
| `PORT`                             | `3000`               | Порт HTTP API и health checks                                                                                                                     |
| `METRICS_PORT`                     | `9464`               | Порт `GET /metrics`                                                                                                                               |
| `LOG_LEVEL`                        | `info`               | `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent`                                                                                      |
| `SHUTDOWN_TIMEOUT_MS`              | `15000`              | Сколько ждать завершения начатой обработки при остановке, мс                                                                                      |
| `DATABASE_URL`                     | — (обязательна)      | `postgresql://user:password@host:5432/db?schema=public`                                                                                           |
| `DATABASE_POOL_MAX`                | `10`                 | Размер пула соединений (1–200)                                                                                                                    |
| `DATABASE_TRANSACTION_MAX_RETRIES` | `3`                  | Повторы всей транзакции при deadlock и serialization failure (0–10)                                                                               |
| `RABBITMQ_URL`                     | — (обязательна)      | `amqp://user:password@host:5672`                                                                                                                  |
| `RABBITMQ_PREFETCH`                | `10`                 | Сообщений в обработке на consumer (1–1000)                                                                                                        |
| `RABBITMQ_MAX_RETRIES`             | `5`                  | Повторов временной ошибки до отправки в DLQ (0–100)                                                                                               |
| `RABBITMQ_RETRY_DELAY_MS`          | `10000`              | Задержка перед повтором, мс                                                                                                                       |
| `CURRENCY_RATES_USD`               | — (обязательна)      | Курсы `CODE:RATE` через запятую, например `USD:1,EUR:1.08,THB:0.031,BTC:95000`. Курс — сколько USD стоит единица валюты; USD обязателен и равен 1 |

### Только Docker Compose

| Переменная                                             | По умолчанию                                     | Описание                                                   |
| ------------------------------------------------------ | ------------------------------------------------ | ---------------------------------------------------------- |
| `APP_PORT`                                             | `3000`                                           | Порт API на хосте                                          |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`    | `tournament_betting`, `tournament`, `tournament` | База и пользователь PostgreSQL                             |
| `POSTGRES_PORT`                                        | `5432`                                           | Порт PostgreSQL на хосте                                   |
| `POSTGRES_EXPORTER_PASSWORD`                           | `exporter`                                       | Пароль роли `postgres_exporter` (только чтение статистики) |
| `RABBITMQ_DEFAULT_USER`, `RABBITMQ_DEFAULT_PASS`       | `tournament`, `tournament`                       | Пользователь RabbitMQ                                      |
| `RABBITMQ_PORT`, `RABBITMQ_MANAGEMENT_PORT`            | `5672`, `15672`                                  | AMQP и management UI на хосте                              |
| `PROMETHEUS_PORT`, `ALERTMANAGER_PORT`, `GRAFANA_PORT` | `9090`, `9093`, `3001`                           | Порты мониторинга на хосте                                 |
| `GRAFANA_ADMIN_USER`, `GRAFANA_ADMIN_PASSWORD`         | `admin`, `admin`                                 | Вход в Grafana                                             |
| `ALERT_WEBHOOK_URL`                                    | `http://alert-receiver:8080/alerts`              | Куда Alertmanager отправляет уведомления                   |

В контейнере `app` строки подключения собираются из переменных PostgreSQL и RabbitMQ,
`NODE_ENV=production`; `LOG_LEVEL`, размеры пула, параметры retry и курсы берутся из `.env`.
Значения по умолчанию годятся только для локального окружения: реальные секреты в
репозиторий не попадают (`.env` в `.gitignore`).

## 10. Local Development

Требования: Node.js 22.12+ (линия 22), npm 10+, Docker с Docker Compose v2.

### Вариант 1: всё в Docker Compose

```bash
docker compose up --build
```

Поднимаются PostgreSQL, RabbitMQ, однократный `migrate` (применяет миграции), приложение,
postgres_exporter, Prometheus, Alertmanager, `alert-receiver` и Grafana. Приложение
стартует после того, как PostgreSQL и RabbitMQ здоровы и миграции применены.

### Вариант 2: инфраструктура в Docker, приложение локально

```bash
# Установка зависимостей (postinstall генерирует Prisma Client)
npm ci

# Локальная конфигурация
cp .env.example .env

# Запуск инфраструктуры
docker compose up -d postgres rabbitmq

# Применение миграций
npm run prisma:migrate:deploy

# Запуск приложения в watch-режиме
npm run start:dev
```

Если раньше запускался вариант 1, остановите контейнер приложения, чтобы освободить порт:
`docker compose stop app`. Prometheus из Docker Compose собирает метрики контейнера `app`,
а не процесса на хосте.

### Адреса

| Сервис              | Адрес                                                                 | Учётные данные              |
| ------------------- | --------------------------------------------------------------------- | --------------------------- |
| Leaderboard API     | http://localhost:3000/api/v1/leaderboard                              | —                           |
| Swagger             | http://localhost:3000/api/docs                                        | —                           |
| Health              | http://localhost:3000/health/live, http://localhost:3000/health/ready | —                           |
| PostgreSQL          | `localhost:5432`, база `tournament_betting`                           | `tournament` / `tournament` |
| RabbitMQ AMQP       | `localhost:5672`                                                      | `tournament` / `tournament` |
| RabbitMQ management | http://localhost:15672                                                | `tournament` / `tournament` |
| Grafana             | http://localhost:3001                                                 | `admin` / `admin`           |
| Prometheus          | http://localhost:9090 (Status → Targets, Alerts)                      | —                           |
| Alertmanager        | http://localhost:9093                                                 | —                           |
| Уведомления алертов | `docker compose logs -f alert-receiver`                               | —                           |

### Полезные команды

```bash
npm run build          # компиляция в dist/
npm run start:prod     # запуск собранного приложения: node dist/src/main.js
npm run lint           # ESLint
npm run format:check   # Prettier (npm run format — исправить)
npm run typecheck      # tsc --noEmit
```

Остановка: `docker compose down`; вместе с данными (volumes): `docker compose down -v`.

## 11. Database Migrations

- Схема описана в `prisma/schema.prisma`; CHECK-ограничения, которые Prisma не описывает,
  дописаны SQL-кодом в файл миграции.
- Миграции лежат в `src/infrastructure/database/migrations` (путь задан в `prisma.config.ts`).
- Prisma Client генерируется в `src/infrastructure/database/generated` (в Git не хранится):
  автоматически после `npm ci` или командой `npm run prisma:generate`.

| Задача                                        | Команда                                                             |
| --------------------------------------------- | ------------------------------------------------------------------- |
| Применить миграции (локально, CI, production) | `npm run prisma:migrate:deploy`                                     |
| Применить миграции в Docker Compose           | `docker compose up migrate` (выполняется и при `docker compose up`) |
| Создать миграцию после изменения схемы        | `npm run prisma:migrate:dev -- --name <name>`                       |
| Посмотреть состояние                          | `npx prisma migrate status`                                         |

`prisma.config.ts` берёт `DATABASE_URL` из окружения, а если его нет — из `.env`. После
создания миграции проверьте SQL-файл: CHECK-ограничения и данные, которых нет в схеме Prisma,
добавляются вручную. Применённые миграции не редактируются.

## 12. Running Tests

### Unit

Без внешней инфраструктуры:

```bash
npm test
npm run test:cov   # с отчётом покрытия в coverage/unit
```

Расчёт очков, конвертация и округление, конфигурация курсов, валидация событий, переходы
состояний ставки, сумма компенсации, политика ACK/retry/DLQ consumer'а, классификация ошибок
БД, повтор транзакций, Producer, фильтр ошибок HTTP, метрики, очистка секретов.

### Integration и E2E

Нужна отдельная тестовая инфраструктура: PostgreSQL на порту 55432 и RabbitMQ на порту 55672
с данными в памяти (tmpfs), профиль `test` Docker Compose:

```bash
docker compose --profile test up -d postgres-test rabbitmq-test
```

```bash
npm run test:integration
npm run test:e2e
```

```bash
npm run test:all   # unit, integration и E2E подряд
```

Перед запуском тесты применяют миграции к тестовой базе и отказываются работать, если имя
базы или пользователь RabbitMQ не оканчиваются на `_test`: тесты очищают таблицы и очереди.
Настройки — в `.env.test` (короткие задержки retry: 3 повтора по 500 мс).

- **Integration** (реальный PostgreSQL): settlement и rollback, журнал, агрегат счёта,
  повторная доставка, уникальность `eventId` и `betId`, параллельная обработка одной ставки
  и одного игрока, повтор транзакции при настоящем deadlock, атомарность при сбоях на
  промежуточных шагах (failpoints в тестовых репозиториях), запросы рейтинга.
- **E2E** (Producer → RabbitMQ → Consumer → PostgreSQL → Leaderboard API): полный поток
  обоих событий, retry и DLQ, API и Swagger, изменение курса между settlement и rollback
  (перезапуск приложения с новым курсом), observability: логи, метрики, отказ и
  восстановление PostgreSQL и RabbitMQ через TCP-прокси.

Обязательные сценарии §12.4 и где они проверены:

| Сценарий                                             | Тест                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------- |
| Settlement в USD, EUR, THB                           | `test/e2e/event-flow.e2e-spec.ts`, `test/unit/scoring/scoring.service.spec.ts`  |
| Повтор того же `eventId`                             | `test/e2e/event-flow.e2e-spec.ts`, `test/integration/settlement.spec.ts`        |
| Разные `eventId` для уже рассчитанной ставки         | `test/e2e/event-flow.e2e-spec.ts`, `test/integration/settlement.spec.ts`        |
| Rollback после settlement                            | `test/e2e/event-flow.e2e-spec.ts`, `test/integration/settlement.spec.ts`        |
| Повторный rollback с тем же и с новым `eventId`      | `test/e2e/event-flow.e2e-spec.ts`, `test/integration/settlement.spec.ts`        |
| Rollback неизвестной ставки                          | `test/e2e/event-flow.e2e-spec.ts` (дожидается settlement; без settlement — DLQ) |
| Неизвестная валюта, некорректная сумма               | `test/e2e/event-flow.e2e-spec.ts`, `test/unit/events/event-validation.spec.ts`  |
| Два параллельных settlement                          | `test/e2e/event-flow.e2e-spec.ts`, `test/integration/concurrency.spec.ts`       |
| Два выигрыша одного игрока                           | `test/e2e/event-flow.e2e-spec.ts`, `test/integration/atomicity.spec.ts`         |
| Изменение курса после settlement                     | `test/e2e/rate-change.e2e-spec.ts`, `test/integration/atomicity.spec.ts`        |
| Игрок без очков, больше 100 игроков, одинаковые очки | `test/e2e/leaderboard-api.e2e-spec.ts`, `test/integration/leaderboard.spec.ts`  |

Тесты атомарности §21.11 (пункты 1–10) — `test/integration/atomicity.spec.ts`, проверки
observability §22.11 — `test/e2e/observability.e2e-spec.ts`.

### Конфигурация мониторинга

Нужен Docker (используются образы Prometheus и Alertmanager из `docker-compose.yml`):

```bash
npm run check:monitoring     # promtool check config, amtool check-config
npm run test:alerts          # unit-тесты правил алертов (promtool test rules)
npm run test:alert-routing   # маршрутизация уведомлений (amtool config routes test)
```

### Статические проверки

```bash
npm run lint && npm run format:check && npm run typecheck && npm run build
```

## 13. Publishing Test Events

Producer — `BetEventProducer` (`src/modules/events/producers`). CLI-скрипты используют его:
публикуют в `bet.events` с publisher confirm и печатают опубликованные события в stdout
в виде JSON. Логи CLI идут в stderr, по умолчанию только `warn` и выше. Ошибка, включая
неизвестную опцию, печатается в stderr одной строкой `Error: …`, код выхода — 1.

С хоста (нужны `npm ci` и `.env`):

```bash
npm run publish:settled -- --currency EUR --stake 50.00 --win 120.50
npm run publish:rollback -- --bet <betId> --player <playerId>
```

В контейнере приложения (`npm` не нужен):

```bash
docker compose exec app node dist/scripts/publish-settled.js --currency EUR --win 120.50
docker compose exec app node dist/scripts/publish-rollback.js --bet <betId> --player <playerId>
```

Параметры `publish:settled`:

| Параметр                          | По умолчанию  | Описание                                                     |
| --------------------------------- | ------------- | ------------------------------------------------------------ |
| `--currency`                      | `USD`         | Валюта                                                       |
| `--stake`                         | `10.00`       | Ставка                                                       |
| `--win`                           | `25.50`       | Выигрыш                                                      |
| `--player`, `--bet`, `--event-id` | новые UUID    | Игрок, ставка, событие                                       |
| `--version`                       | `1`           | `eventVersion`                                               |
| `--occurred-at`, `--settled-at`   | текущее время | Временные метки                                              |
| `--count N`                       | `1`           | N разных ставок с теми же параметрами                        |
| `--repeat N`                      | `1`           | Опубликовать одно и то же событие N раз (повторная доставка) |
| `--payload '<json>'`              | —             | Произвольный payload без проверки (для DLQ)                  |

Параметры `publish:rollback`: `--bet` и `--player` (обязательны, из вывода
`publish:settled`), `--event-id`, `--version` (по умолчанию `2`), `--occurred-at`, `--repeat`,
`--payload`.

Сценарии:

```bash
# Повторная доставка: событие трижды, очки начислены один раз
npm run publish:settled -- --win 10.00 --repeat 3

# Rollback, пришедший раньше settlement: ждёт ставку на retry и применяется после неё
BET=$(node -p 'crypto.randomUUID()'); PLAYER=$(node -p 'crypto.randomUUID()')
npm run publish:rollback -- --bet "$BET" --player "$PLAYER"
npm run publish:settled -- --bet "$BET" --player "$PLAYER" --win 50.00

# Неизвестная валюта и некорректное событие — в DLQ
npm run publish:settled -- --currency GBP
npm run publish:settled -- --payload '{"eventType":"bet.settled","winAmount":-1}'
```

Сообщения DLQ видны в management UI: Queues → `bet.events.dlq` → Get messages.

### Seed

```bash
# События полным путём Producer → RabbitMQ → Consumer → PostgreSQL
npm run seed -- --players 20 --bets-per-player 5 --rollbacks 3

# Массовая вставка согласованных данных прямо в PostgreSQL (для EXPLAIN и нагрузки на рейтинг)
npm run seed -- --mode database --players 100000
```

Режим `database` пишет в таблицы в обход обработчиков и отказывается работать при
`NODE_ENV=production`. Образ приложения запускается с этим значением, поэтому в контейнере
режим включается явно:

```bash
docker compose exec -e NODE_ENV=development app node dist/scripts/seed.js --mode database --players 100000
```

## 14. Example Requests and Responses

Пример ниже выполнен на Docker Compose; в базе уже были данные `seed --mode database`.

Settlement в EUR:

```bash
npm run publish:settled -- --currency EUR --stake 50.00 --win 120.50
```

```json
{
  "eventId": "ae14b571-7064-4b16-9d8c-fe4629f462c6",
  "eventType": "bet.settled",
  "eventVersion": 1,
  "occurredAt": "2026-12-09T20:53:31.404Z",
  "betId": "b57dd8b8-9215-40b3-9111-641f84926458",
  "playerId": "98359f71-2ce8-44ad-b537-ffd2670cd2e8",
  "currency": "EUR",
  "stake": "50.00",
  "winAmount": "120.50",
  "settledAt": "2026-12-09T20:53:31.404Z"
}
```

Лог приложения:

```json
{
  "level": "info",
  "timestamp": "2026-12-09T20:53:31.454Z",
  "service": "tournament-betting",
  "environment": "production",
  "eventType": "bet.settled",
  "correlationId": "ae14b571-7064-4b16-9d8c-fe4629f462c6",
  "traceId": "6ab93999bd67310471358fd4c60365e1",
  "retryAttempt": 0,
  "redelivered": false,
  "eventId": "ae14b571-7064-4b16-9d8c-fe4629f462c6",
  "betId": "b57dd8b8-9215-40b3-9111-641f84926458",
  "playerId": "98359f71-2ce8-44ad-b537-ffd2670cd2e8",
  "context": "BetSettledConsumer",
  "durationMs": 44.108993,
  "message": "Bet settlement processed"
}
```

Рейтинг (120.50 EUR × 1.08 = 130.14 очка):

```bash
curl -i -H 'X-Player-Id: 98359f71-2ce8-44ad-b537-ffd2670cd2e8' http://localhost:3000/api/v1/leaderboard
```

```text
HTTP/1.1 200 OK
X-Request-Id: d3385bff-b226-49b5-b4af-8de0efc43bb7
Content-Type: application/json; charset=utf-8
```

```json
{
  "top": [
    { "rank": 1, "playerId": "12e80b5d-952a-4261-a8f2-f64d926723f9", "score": "213827.814740" },
    { "rank": 2, "playerId": "89cc4834-61bf-40e4-8360-736587202f01", "score": "182176.109950" }
  ],
  "currentPlayer": {
    "playerId": "98359f71-2ce8-44ad-b537-ffd2670cd2e8",
    "rank": 99876,
    "score": "130.140000"
  }
}
```

(`top` сокращён до двух записей из 100.)

Состояние в PostgreSQL:

```text
 status  | currency |  win_amount  | exchange_rate_usd | score_awarded | event_version
---------+----------+--------------+-------------------+---------------+---------------
 SETTLED | EUR      | 120.50000000 |      1.0800000000 |    130.140000 |             1

  type  |   amount
--------+------------
 CREDIT | 130.140000
```

Rollback той же ставки:

```bash
npm run publish:rollback -- --bet b57dd8b8-9215-40b3-9111-641f84926458 --player 98359f71-2ce8-44ad-b537-ffd2670cd2e8
```

```json
{
  "eventId": "d3a55aee-52eb-4ebb-bafb-4cc27fcf45de",
  "eventType": "bet.rollback",
  "eventVersion": 2,
  "occurredAt": "2026-12-09T20:53:48.876Z",
  "betId": "b57dd8b8-9215-40b3-9111-641f84926458",
  "playerId": "98359f71-2ce8-44ad-b537-ffd2670cd2e8"
}
```

```json
{
  "currentPlayer": {
    "playerId": "98359f71-2ce8-44ad-b537-ffd2670cd2e8",
    "rank": 100022,
    "score": "0.000000"
  }
}
```

```text
   status    | score_awarded | event_version
-------------+---------------+---------------
 ROLLED_BACK |    130.140000 |             2

  type  |   amount
--------+------------
 CREDIT | 130.140000
 DEBIT  | 130.140000
```

Ошибки запроса:

```bash
curl http://localhost:3000/api/v1/leaderboard
```

```json
{
  "statusCode": 400,
  "error": "Bad Request",
  "message": "X-Player-Id header is required",
  "requestId": "e2ec3aa8-9974-428a-b9a5-c7437b817e05"
}
```

```bash
curl -H 'X-Player-Id: not-a-uuid' -H 'X-Request-Id: demo-request-1' http://localhost:3000/api/v1/leaderboard
```

```json
{
  "statusCode": 400,
  "error": "Bad Request",
  "message": "X-Player-Id header must be a UUID",
  "requestId": "demo-request-1"
}
```

Игрок без очков — `currentPlayer: null`, `top` при этом содержит игроков, если они есть:

```json
{ "top": [], "currentPlayer": null }
```

Health:

```bash
curl http://localhost:3000/health/ready
```

```json
{ "status": "ok", "checks": { "database": "up", "rabbitmq": "up", "shutdown": "running" } }
```

## 15. Error Handling

### Ошибки обработки событий

Каждая ошибка имеет стабильный код (`errorCode` в логе, label `error_code` в метриках).
Категория определяет судьбу сообщения.

| Код                             | Категория       | Что происходит                                                                  | Уровень лога                         |
| ------------------------------- | --------------- | ------------------------------------------------------------------------------- | ------------------------------------ |
| — (дубликат `eventId`)          | Дубликат        | ACK без бизнес-эффекта, `bet_events_duplicate_total`                            | `info`                               |
| `MALFORMED_MESSAGE`             | Постоянная      | Тело не JSON-объект → DLQ                                                       | `error`                              |
| `EVENT_TYPE_MISMATCH`           | Постоянная      | `eventType` не совпадает с очередью → DLQ                                       | `error`                              |
| `VALIDATION_FAILED`             | Постоянная      | Нарушены формат или обязательность полей → DLQ                                  | `error`                              |
| `UNSUPPORTED_CURRENCY`          | Постоянная      | Валюты нет в `CURRENCY_RATES_USD` → DLQ                                         | `error`                              |
| `SCORE_OUT_OF_RANGE`            | Постоянная      | Очки не помещаются в `NUMERIC(20,6)` → DLQ                                      | `error`                              |
| `SCORE_INVARIANT_VIOLATION`     | Постоянная      | Счёт игрока меньше списания: транзакция откатывается → DLQ                      | `error`                              |
| `DATABASE_CONSTRAINT_VIOLATION` | Постоянная      | Нарушено ограничение БД → DLQ                                                   | `error`                              |
| `INVALID_STATE_TRANSITION`      | Бизнес-конфликт | Переход состояния недопустим → DLQ                                              | `warn`                               |
| `PLAYER_MISMATCH`               | Бизнес-конфликт | `playerId` не совпадает со ставкой → DLQ                                        | `warn`                               |
| `STALE_EVENT_VERSION`           | Бизнес-конфликт | Версия события не новее применённой → DLQ                                       | `warn`                               |
| `BET_NOT_FOUND`                 | Временная       | Rollback раньше settlement → retry, затем DLQ                                   | `warn`, при отправке в DLQ — `error` |
| `DATABASE_UNAVAILABLE`          | Временная       | PostgreSQL недоступен или таймаут → retry, затем DLQ                            | `error`                              |
| `DATABASE_TRANSACTION_FAILED`   | Временная       | Deadlock или serialization failure после повторов транзакции → retry, затем DLQ | `error`                              |
| `UNEXPECTED_ERROR`              | Временная       | Неизвестная ошибка → retry, затем DLQ                                           | `error`                              |

Любая ошибка откатывает транзакцию целиком: частичного начисления не бывает, `eventId` не
регистрируется, и повтор не считается дубликатом. Deadlock и serialization failure сначала
повторяются внутри процесса (`DATABASE_TRANSACTION_MAX_RETRIES` раз, вся транзакция), и
только потом сообщение уходит на retry через очередь.

### Как разобрать сообщение в DLQ

1. Алерт `DLQMessagesDetected` или панель «DLQ depth» в Grafana показывают, что сообщения
   появились.
2. Причина — в логе приложения по `eventId`: поля `errorCode`, `reason` (`permanent`,
   `conflict`, `retries_exhausted`) и детали (например, статус ставки и версии для
   конфликта).
3. Само сообщение — в management UI (Queues → `bet.events.dlq` → Get messages). У сообщений
   после повторов есть заголовки `x-retry-attempt` и `x-last-error-code`, у всех —
   `x-death` от брокера.
4. После устранения причины (например, settlement наконец опубликован) payload можно
   опубликовать повторно: `npm run publish:rollback -- --payload '<json>'`. Повтор безопасен:
   уже применённое событие распознается по `eventId`.

### Ошибки HTTP

| Статус | Когда                                 | Тело                                                     |
| ------ | ------------------------------------- | -------------------------------------------------------- |
| 400    | `X-Player-Id` отсутствует или не UUID | `{statusCode, error, message, requestId}`                |
| 404    | Неизвестный путь                      | то же                                                    |
| 503    | PostgreSQL недоступен                 | `message: "Service temporarily unavailable"`             |
| 500    | Внутренняя ошибка                     | `message: "Internal server error"`, детали только в логе |

`requestId` совпадает с заголовком `X-Request-Id` ответа и полем `requestId` в логе запроса.

### Алерты

Правила — `docker/prometheus/alerts.yml`, тесты — `docker/prometheus/alerts.test.yml`.
Пороги стартовые, демонстрационные.

| Алерт                        | Severity           | Условие                                                             |
| ---------------------------- | ------------------ | ------------------------------------------------------------------- |
| `ApplicationDown`            | critical           | Prometheus не может собрать метрики приложения 1 мин                |
| `PostgresDown`               | critical           | PostgreSQL недоступен для экспортера или для приложения 1 мин       |
| `RabbitMQDown`               | critical           | RabbitMQ недоступен для Prometheus или для приложения 1 мин         |
| `ConsumerUnavailable`        | critical           | Нет consumers на `bet.settled.queue` или `bet.rollback.queue` 2 мин |
| `QueueBacklogHigh`           | warning / critical | Больше 1 000 / 10 000 ready-сообщений 5 мин                         |
| `DLQMessagesDetected`        | warning            | В `bet.events.dlq` есть сообщения 1 мин                             |
| `EventProcessingErrorsHigh`  | warning / critical | Больше 5% / 25% событий с ошибкой 5 мин (без `BET_NOT_FOUND`)       |
| `EventProcessingLatencyHigh` | warning            | p95 > 1 с или p99 > 2.5 с 5 мин                                     |
| `DatabaseDeadlocksDetected`  | warning            | Новые deadlocks за 5 мин                                            |
| `DatabasePoolExhausted`      | critical           | Пул заполнен и есть ожидающие запросы 1 мин                         |
| `HighApiErrorRate`           | warning / critical | Больше 1% / 5% ответов 5xx 5 мин                                    |
| `HighApiLatency`             | warning            | p95 ответа API > 500 мс 5 мин                                       |
| `DiskSpaceLow`               | warning / critical | Свободного места меньше 3× / 1.5× `disk_free_limit` RabbitMQ        |

Alertmanager группирует уведомления по `alertname`, `severity`, `service`, подавляет
вторичные алерты при отказе приложения, PostgreSQL или RabbitMQ и warning при critical того
же алерта. Демонстрационный получатель пишет уведомления в лог:
`docker compose logs -f alert-receiver`. Адрес получателя задаётся `ALERT_WEBHOOK_URL`.

## 16. Known Limitations

- **Стоимость запроса позиции.** Запрос §10.4 считает игроков выше текущего: для лидеров
  он идёт по индексу (0.1–0.3 мс), для середины и конца рейтинга на 100 000 игроков — Seq Scan
  около 30 мс (замеры — DEC-025). При росте рейтинга на порядки нужен предрасчёт рангов.
- **Inbox растёт без ограничений.** `processed_events` хранит каждое событие; очистки по
  сроку нет. Её можно добавить, если источник гарантирует, что старые события не
  доставляются повторно.
- **Окно ожидания rollback ограничено.** Rollback, пришедший раньше settlement, ждёт
  `RABBITMQ_MAX_RETRIES × RABBITMQ_RETRY_DELAY_MS` (по умолчанию ~50 с), затем уходит в DLQ
  и требует повторной публикации вручную. Таблицы ожидающих rollback нет (DEC-017).
- **Порядок событий.** Защита построена на `eventVersion` для последовательности
  settlement → rollback. Немонотонные версии от источника или settlement после rollback
  той же ставки обрабатываются как конфликт и попадают в DLQ (DEC-009).
- **Курсы.** Читаются при старте, изменение требует перезапуска. Применяется курс на
  момент обработки события сервисом, а не на момент `settledAt`; история курсов не хранится,
  кроме применённого курса в каждой ставке.
- **Одно начисление и одно списание на ставку.** `UNIQUE (bet_id, type)` не допускает
  частичных корректировок и повторных расчётов одной ставки.
- **Нет аутентификации API.** Позицию любого игрока может запросить любой клиент.
- **Ранг уникален.** Игроки с равными очками получают разные места (tie-break по UUID);
  одинаковых мест (`RANK()`) нет.
- **Бизнес-метрики приблизительны.** Счётчики очков в Prometheus — float64; источник истины
  для сверки — `score_ledger`.
- **Observability.** Трассировка ограничена передачей W3C `traceparent` и `traceId` в логах,
  OpenTelemetry не развёрнут; CPU и память контейнеров (в том числе PostgreSQL) не собираются;
  `DiskSpaceLow` считается по метрикам диска RabbitMQ (DEC-030, DEC-031).
- **Покрытие `npm run test:cov`** считает только unit-тесты: инфраструктурный код
  (репозитории, RabbitMQ, health) проверяется integration- и E2E-тестами, которые в отчёт
  покрытия не входят.
- **CI** (`.github/workflows/ci.yml`) рассчитан на репозиторий, корнем которого является этот
  проект.
