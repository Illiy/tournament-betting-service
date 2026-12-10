# Tournament Betting Service

Сервис турнира на ставках (техническая документация v1.4). Worker получает из RabbitMQ события
`bet.settled` и `bet.rollback` и начисляет зарегистрированным игрокам 1 очко за каждый 1 USD
чистого выигрыша: `winAmount` — уже net, `stake` из него не вычитается (DEC-044). Сумма
переводится в USD по снимку курсов, действовавшему на момент `settledAt` (DEC-046); rollback
списывает ровно то, что было начислено. API регистрирует и аутентифицирует пользователей
(DEC-052 — DEC-054) и отдаёт лидерборд: топ-100 всех зарегистрированных игроков, включая игроков
с нулём (DEC-045), и позицию текущего игрока, которого API определяет по access token.
Администратор получает dev-tools: публикацию тестовых событий и просмотр их пути (DEC-058).

Модульный монолит на NestJS: одна кодовая база, два процесса — API и Worker (DEC-060).
PostgreSQL — источник истины, RabbitMQ — доставка событий. Повторная доставка, сбои между
RabbitMQ и PostgreSQL и нарушение порядка событий одной ставки не дают повторного или частичного
бизнес-эффекта.

Фронтенды из §24 технической документации (User Frontend и Developer Console) не реализованы —
решение заказчика (DEC-059). Backend для них готов; что именно готово и как проверить сценарии
без UI — разделы [18](#18-starting-api-worker-and-both-frontends)–[21](#21-ports-cors-and-frontend-environment-variables).

Документы репозитория:

- `README.md` — этот файл, справочник: что делает сервис, как его запустить и эксплуатировать,
  контракты, API, команды, таблицы ошибок, алертов и переменных;
- [`DECISIONS.md`](DECISIONS.md) — почему сделано так: контекст, выбор, отвергнутые варианты,
  последствия. Решения v1.4 — DEC-044 — DEC-068; решения, которые v1.4 отменила, помечены
  `Superseded by` и сохранены;
- [`AGENTS.md`](AGENTS.md) — правила для разработчиков и AI coding agents.

README говорит, что происходит и что видит оператор, и ссылается на запись DEC за устройством и
причинами; запись DEC не повторяет таблицы и команды README.

## Быстрый старт

Нужны Node.js 22.12+ (линия 22), pnpm 10.28+ (`corepack enable` включает версию из поля
`packageManager`), Docker с Docker Compose v2 и `openssl`.

```bash
corepack enable
pnpm install                       # зависимости и Prisma Client (postinstall)
cp .env.example .env
# секрет подписи JWT: заменить значение-заглушку случайным
sed -i.bak "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 48)|" .env && rm .env.bak
docker compose up -d --wait postgres rabbitmq rabbitmq-users
pnpm db:migrate
pnpm dev                           # API (:3000) и Worker в watch-режиме
```

Когда в логе появятся `Application started` (API) и `Worker started`, в другом терминале
зарегистрируйте игрока, опубликуйте settlement и посмотрите рейтинг:

```bash
REGISTER=$(curl -s http://localhost:3000/api/v1/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"player@example.com","password":"correct-horse-battery-staple"}')
TOKEN=$(node -pe 'JSON.parse(process.argv[1]).accessToken' "$REGISTER")
PLAYER_ID=$(node -pe 'JSON.parse(process.argv[1]).user.id' "$REGISTER")

# ставка 50.00 EUR, чистый выигрыш 70.50 EUR: 70.50 × 1.08 = 76.140000 очка
pnpm publish:settled --player "$PLAYER_ID" --currency EUR --stake 50.00 --win 70.50

curl -s http://localhost:3000/api/v1/leaderboard -H "Authorization: Bearer $TOKEN"
```

| Адрес                                    | Что там                                                                             |
| ---------------------------------------- | ----------------------------------------------------------------------------------- |
| http://localhost:3000/api/v1/leaderboard | Leaderboard API (нужен `Authorization: Bearer`)                                     |
| http://localhost:3000/api/docs           | Swagger UI (JSON: `/api/docs-json`)                                                 |
| http://localhost:3000/health/ready       | Readiness API                                                                       |
| http://localhost:15672                   | RabbitMQ management UI: администратор `tournament` / `tournament` из `.env.example` |

Вариант «всё в Docker Compose», с мониторингом (Grafana, Prometheus, Alertmanager), — в
[разделе 10](#10-local-development). Если на машине осталась база версии до v1.4, миграция
v1.4 остановится (DEC-063). `docker compose down -v` удаляет volumes вместе со всеми данными:
так можно только с локальным тестовым окружением. Базу с ценными данными сначала сохраните
(`pnpm db:backup`) и переносите отдельной data migration — [раздел 11](#11-database-migrations).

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
17. [Monorepo Workspace Structure](#17-monorepo-workspace-structure)
18. [Starting API, Worker and both Frontends](#18-starting-api-worker-and-both-frontends)
19. [User Frontend walkthrough](#19-user-frontend-walkthrough)
20. [Developer Console walkthrough](#20-developer-console-walkthrough)
21. [Ports, CORS and frontend environment variables](#21-ports-cors-and-frontend-environment-variables)

## 1. Project Overview

Онлайн-казино проводит турнир: игроки получают очки за выигрыши, лидерборд показывает лучших.
Ставки рассчитывает внешняя система; она публикует в RabbitMQ событие о расчёте ставки
(`bet.settled`) и об отмене расчёта (`bet.rollback`). Сервис:

- принимает события в Worker, проверяет их и применяет в одной транзакции PostgreSQL: состояние
  ставки, запись в журнале очков `score_ledger`, агрегат `player_scores`;
- начисляет `winAmount × курс USD` по снимку курсов на `settledAt`, округляя один раз до 6 знаков;
- при rollback списывает сохранённые очки ставки компенсирующей записью журнала;
- гарантирует ровно один бизнес-эффект события при повторной доставке (inbox
  `processed_events`) и применяет события ставки строго по `betVersion`;
- отдаёт через API топ-100 и позицию текущего игрока; игрок определяется по JWT;
- регистрирует игроков, выдаёт и отзывает сессии, позволяет администратору блокировать
  пользователей и пользоваться dev-tools.

| Возможность                                                 | Где описана                                                                                                                        |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Обработка `bet.settled` и `bet.rollback`, идемпотентность   | [4](#4-business-rules), [5](#5-event-contracts)                                                                                    |
| Порядок событий ставки, delayed retry и DLQ                 | [7](#7-rabbitmq-topology), [15](#15-error-handling)                                                                                |
| Лидерборд по JWT                                            | [8](#8-api-documentation)                                                                                                          |
| Регистрация, вход, refresh, logout, роли и блокировка       | [8](#8-api-documentation)                                                                                                          |
| Dev-tools: публикация событий, путь события, ставки, журнал | [8](#8-api-documentation), [20](#20-developer-console-walkthrough)                                                                 |
| Сверка журнала и рейтинга, backup и restore                 | [11](#11-database-migrations)                                                                                                      |
| Логи, метрики, алерты, дашборд Grafana                      | [2](#2-architecture-overview), [15](#15-error-handling)                                                                            |
| User Frontend и Developer Console                           | не реализованы (DEC-059), [18](#18-starting-api-worker-and-both-frontends)–[21](#21-ports-cors-and-frontend-environment-variables) |

Решения §34 технической документации, утверждённые для v1.4:

| Вопрос                         | Решение                                                                             | DEC     |
| ------------------------------ | ----------------------------------------------------------------------------------- | ------- |
| Семантика `winAmount`          | Чистый выигрыш; `stake` не вычитается; `winAmount ≥ 0`, `stake > 0`                 | DEC-044 |
| Игроки без очков               | В рейтинге все игроки `PLAYER`, строка с нулём создаётся при регистрации            | DEC-045 |
| Курс                           | Неизменяемый снимок, действовавший на `settledAt`; версия снимка хранится в ставке  | DEC-046 |
| Порядок событий                | Producer публикует по порядку; Consumer применяет только `betVersion = current + 1` | DEC-047 |
| Идентификатор события и версии | `eventId` (или AMQP `messageId`); `schemaVersion` отдельно от `betVersion`          | DEC-048 |

## 2. Architecture Overview

### Процессы

```text
 Producer (BetEventProducer)                 Клиенты API: curl, Swagger UI,
 CLI-скрипты, dev-tools API, тесты           в будущем — фронтенды (раздел 18)
            │ persistent, publisher confirm,           │ JSON, Bearer JWT,
            │ mandatory, messageId = eventId           │ refresh — cookie HttpOnly
            ▼                                          ▼
 ┌─────────────────────────────────────┐    ┌──────────────────────────────────────┐
 │ RabbitMQ                            │    │ API — apps/api (:3000)               │
 │ bet.events (topic)                  │    │ auth, users (admin), leaderboard,    │
 │   bet.settled, bet.rollback         │    │ dev-tools, health; Producer          │
 │   → bet.events.queue                │◀───│ для dev-tools                        │
 │     single active consumer          │    │ роль БД tournament_api_access        │
 │ bet.retry (direct)                  │    └──────────────────┬───────────────────┘
 │   → bet.retry.{5s,30s,2m}.queue     │                       │
 │     TTL → обратно в bet.events      │                       │
 │ bet.dlx (direct)                    │                       │
 │   → bet.settled.dlq                 │                       │
 │   → bet.rollback.dlq                │                       │
 └──────────────────┬──────────────────┘                       │
                    │ prefetch 1, manual ACK после COMMIT      │
                    ▼                                          │
 ┌─────────────────────────────────────┐                       │
 │ Worker — apps/worker (health :3002) │                       │
 │ consumer → разбор и проверка →      │                       │
 │ handler: одна транзакция            │                       │
 │ inbox → ставка → снимок курса →     │                       │
 │ ledger → player_scores              │                       │
 │ роль БД tournament_worker_access    │                       │
 └──────────────────┬──────────────────┘                       │
                    ▼                                          ▼
              ┌──────────────────────────────────────────────────┐
              │ PostgreSQL — источник истины                     │
              └──────────────────────────────────────────────────┘
```

| Процесс | Запуск                                                               | Что делает                                                                                                                          | Порты                                         | Роль БД                    |
| ------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | -------------------------- |
| API     | `pnpm dev:api`, контейнер `api`                                      | HTTP: auth, администрирование пользователей, лидерборд, dev-tools, health; публикует тестовые события через Producer                | 3000 — HTTP; 9464 — `/metrics` (внутренний)   | `tournament_api_access`    |
| Worker  | `pnpm dev:worker`, контейнер `worker`                                | Consumer `bet.events.queue`: settlement, rollback, retry, DLQ; регистрирует снимок курсов при старте; retention диагностики событий | 3002 — health; 9465 — `/metrics` (внутренние) | `tournament_worker_access` |
| CLI     | `pnpm publish:*`, `seed`, `dlq:redrive`, `create-admin`, `reconcile` | Публикация тестовых событий, наполнение, возврат из DLQ, создание администратора, сверка                                            | —                                             | по задаче команды          |

Процессы независимы: остановка API не останавливает обработку событий, остановка Worker не
мешает читать рейтинг (DEC-060). У каждого своя роль PostgreSQL без DDL (DEC-061), а в Docker
Compose — и свой пользователь RabbitMQ с минимальными правами (DEC-067,
[раздел 7](#пользователи-и-права)).

### Модули

Весь backend-код — в `apps/api/src`; Worker (`apps/worker/src`) содержит только точку входа и
модуль процесса и импортирует модули из `apps/api/src`.

| Модуль                    | Каталог                                | Процесс          | Ответственность                                                                                                                                            |
| ------------------------- | -------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth`                    | `apps/api/src/modules/auth`            | API              | Регистрация, вход, refresh rotation, logout, JWT guard, роли, CSRF, rate limit                                                                             |
| `users`                   | `apps/api/src/modules/users`           | API              | Пользователи, блокировка и разблокировка администратором с аудитом                                                                                         |
| `leaderboard`             | `apps/api/src/modules/leaderboard`     | API              | REST API и SQL рейтинга                                                                                                                                    |
| `dev-tools`               | `apps/api/src/modules/dev-tools`       | API              | Публикация тестовых событий, путь события, ставки, журнал игрока, пользователи — только `ADMIN`                                                            |
| `events`                  | `apps/api/src/modules/events`          | API и Worker     | DTO и разбор событий, Producer (`events-publisher.module.ts`), consumer, handlers, inbox, диагностика, пауза, возврат из DLQ (`events-consumer.module.ts`) |
| `bets`                    | `apps/api/src/modules/bets`            | Worker           | Состояние ставок и переходы, `BetsService` (settle, rollback), репозитории `bets`, `score_ledger`, `player_scores`, игроков                                |
| `scoring`                 | `apps/api/src/modules/scoring`         | Worker           | Снимки курсов (`CurrencyRateSnapshotService`), конвертация, расчёт и округление очков (`ScoringService`)                                                   |
| `reconciliation`          | `apps/api/src/modules/reconciliation`  | CLI              | Сверка `score_ledger` с `player_scores` и ставками, пересчёт проекции                                                                                      |
| `audit`                   | `apps/api/src/modules/audit`           | API, Worker, CLI | Запись `admin_audit_log`: действия администратора, dev-tools, rebuild рейтинга                                                                             |
| `infrastructure/database` | `apps/api/src/infrastructure/database` | все              | Prisma, пулы соединений с таймаутами, `TransactionRunner`, классификация ошибок БД                                                                         |
| `infrastructure/rabbitmq` | `apps/api/src/infrastructure/rabbitmq` | API, Worker, CLI | Подключение, топология (объявляет Worker, проверяют API и CLI), публикация с confirms и `mandatory`, consumer, пауза, retry и DLQ                          |
| `infrastructure/logger`   | `apps/api/src/infrastructure/logger`   | все              | Pino: формат логов, request ID                                                                                                                             |
| `infrastructure/metrics`  | `apps/api/src/infrastructure/metrics`  | API и Worker     | Метрики Prometheus и сервер `/metrics`                                                                                                                     |
| `health`                  | `apps/api/src/health`                  | API и Worker     | Liveness и readiness своего процесса                                                                                                                       |
| `config`                  | `apps/api/src/config`                  | все              | Загрузка и проверка конфигурации (Joi), курсы и scale валют                                                                                                |
| `common`                  | `apps/api/src/common`                  | все              | Коды ошибок, исключения, фильтр ошибок HTTP, декораторы, interceptors, утилиты                                                                             |

Бизнес-правил в consumer нет: он разбирает и проверяет сообщение, передаёт его обработчику и по
результату решает судьбу сообщения (ACK, delayed retry, DLQ).

### Поток settlement

1. Consumer получает сообщение из `bet.events.queue`. Активный consumer один, prefetch только 1,
   и consumer сам выполняет доставленные сообщения строго по одному: события обрабатываются в
   порядке очереди (DEC-049). Consumer определяет формат
   (расширенный или исходный), проверяет `schemaVersion`, тип события по routing key, поля,
   валюту и scale сумм.
2. Одна транзакция READ COMMITTED:
   1. регистрация `eventId` в `processed_events` с отпечатком содержимого: строка уже есть с
      тем же отпечатком — дубликат, транзакция завершается без изменений; с другим —
      `EVENT_ID_CONFLICT`;
   2. игрок: пользователь с ролью `PLAYER` должен существовать, иначе `PLAYER_NOT_FOUND`
      (DEC-050); статус `BLOCKED` обработке не мешает (DEC-051);
   3. `INSERT INTO bets … ON CONFLICT (bet_id) DO NOTHING`, затем `SELECT … FOR UPDATE` —
      строка ставки заблокирована до конца транзакции;
   4. проверка версии: `betVersion = current + 1`, для новой ставки — 1 (DEC-047), и перехода
      `PENDING → SETTLED`;
   5. курс: снимок, действовавший на `settledAt` (DEC-046); очки = `winAmount × курс`, одно
      округление `ROUND_HALF_UP` до 6 знаков;
   6. `UPDATE bets`: статус `SETTLED`, курс, версия снимка, очки, `bet_version`;
   7. `INSERT INTO score_ledger` — `CREDIT`;
   8. атомарное `total_score = total_score + amount` в `player_scores` (строка создана при
      регистрации игрока).
3. После COMMIT — запись диагностики и ACK.

### Поток rollback

1. Consumer получает сообщение и проверяет его.
2. В одной транзакции: регистрация `eventId` → `SELECT … FOR UPDATE` ставки (нет ставки —
   `BET_NOT_FOUND`, delayed retry) → `playerId` совпадает со ставкой (`PLAYER_MISMATCH`) →
   `betVersion = current + 1` → статус `SETTLED` → `DEBIT` на сохранённое `score_awarded` →
   `UPDATE player_scores … WHERE total_score >= amount` → статус `ROLLED_BACK`.
3. После COMMIT — ACK. Изменение курсов после settlement на rollback не влияет.

Порядок блокировок во всех обработчиках одинаков: `processed_events` → строка ставки → строка
счёта игрока.

### Что происходит при сбое

| Момент сбоя           | PostgreSQL          | RabbitMQ                                                                | Итог                          |
| --------------------- | ------------------- | ----------------------------------------------------------------------- | ----------------------------- |
| До начала транзакции  | Изменений нет       | Сообщение не подтверждено, будет доставлено повторно                    | Эффект не потерян             |
| Внутри транзакции     | Всё откатывается    | Delayed retry или DLQ по категории ошибки                               | Нет частичного начисления     |
| PostgreSQL недоступен | Изменений нет       | Consumer на паузе, сообщение возвращается в очередь без расхода попытки | Попытки не тратятся (DEC-037) |
| После COMMIT, до ACK  | Изменения сохранены | Повторная доставка                                                      | Inbox распознаёт дубликат     |
| После ACK             | Изменения сохранены | Сообщение подтверждено                                                  | Обработано                    |

### Наблюдаемость

- **Логи**: JSON в stdout (Pino) с `timestamp`, `level`, `service`, `environment`, `context`; для
  событий — `eventId`, `eventType`, `betId`, `betVersion`, `playerId`, `correlationId`,
  `traceId`, `retryAttempt`, `durationMs`, `errorCode`; для HTTP — `req.id` и `correlationId`
  (равны `X-Request-Id`), метод, путь, статус, `durationMs`. Пароли, токены, cookie и заголовок
  `Authorization` в лог не пишутся.
- **Диагностика событий**: Worker пишет этапы обработки в `event_diagnostics`
  (`PROCESSING_SUCCEEDED`, `PROCESSING_FAILED`, `DUPLICATE`, `RETRY_SCHEDULED`,
  `DEAD_LETTERED`), API — результат публикации из dev-tools; хранение —
  `EVENT_DIAGNOSTICS_RETENTION_HOURS` (DEC-058). Источник истины по очкам — журнал, а не
  диагностика.
- **Метрики**: `GET /metrics` на внутренних портах 9464 (API) и 9465 (Worker); в Docker Compose
  на хост не публикуются. Prometheus собирает оба процесса одним job `tournament-betting`,
  процесс различает метка `component` (`api`, `worker`). Действующую версию набора курсов Worker
  показывает метрикой `currency_rate_config_info{version="<sha256>"}`. IAM: `auth_login_*`,
  `auth_refresh_*`, `auth_sessions_revoked_total`, `auth_rate_limit_hits_total`,
  `auth_access_denied_total{reason}` (`unknown_session`, `session_revoked`, `session_expired`,
  `account_blocked`, `role_changed`); отказ проверки сессии — warn-лог
  `securityEvent: auth.access_denied` без токена.
- **Prometheus** собирает приложение, RabbitMQ (`rabbitmq_prometheus`), PostgreSQL
  (postgres_exporter), себя и Alertmanager; 27 правил алертов, включая мета-алерты о самом
  мониторинге (`infrastructure/prometheus/alerts.yml`, [раздел 15](#алерты)).
- **Alertmanager** маршрутизирует по severity: `critical` и `warning` — в webhook
  (демонстрационный получатель `alert-receiver`), `info` — только в интерфейсе; `Watchdog` раз в
  минуту отправляет сердцебиение в dead man's switch.
- **Grafana**: дашборд «Tournament Betting Service» — Application health, RabbitMQ, Event
  processing, PostgreSQL, Leaderboard API, Business overview, Alerts.

Решения и их обоснование — DEC-028 — DEC-031; отказы и восстановление — DEC-036 — DEC-041.

## 3. Technology Stack

| Компонент             | Технология                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| Runtime               | Node.js 22 LTS (22.12+; образ `node:22.24.0-alpine3.25`)                                       |
| Пакетный менеджер     | pnpm 10.28.0 (workspace, `node-linker=hoisted`), запуск процессов — concurrently 10.1.0        |
| Язык                  | TypeScript 6.0.3, strict                                                                       |
| Backend framework     | NestJS 11.2.12 (почему не 12 — DEC-019)                                                        |
| Database              | PostgreSQL 18.7                                                                                |
| ORM                   | Prisma 7.10.1, driver adapter `@prisma/adapter-pg`, `pg` 8.23.1                                |
| Message broker        | RabbitMQ 4.3.8 (management и prometheus plugins); amqplib 2.4.3, amqp-connection-manager 5.0.1 |
| Аутентификация        | jsonwebtoken 9.0.3 (HS256), @node-rs/argon2 2.2.2 (Argon2id), cookie-parser 1.4.7              |
| Защита HTTP           | helmet 9.0.0, @nestjs/throttler 6.8.0 (счётчики в PostgreSQL)                                  |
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

Версии зависимостей закреплены точно в `package.json` пакетов и в `pnpm-lock.yaml`, образы
Docker — явными тегами.

## 4. Business Rules

**Расчёт очков** (`ScoringService`):

```text
score = winAmount × rateToUsd(currency, снимок курсов на settledAt)
```

`winAmount` — чистый выигрыш (net), уже без ставки: Producer передаёт его таким, сервис `stake`
не вычитает (DEC-044). Курс — сколько USD стоит одна единица валюты в снимке, действовавшем на
`settledAt`. Вычисление точное (decimal.js, 64 значащие цифры), затем один раз округляется
`ROUND_HALF_UP` до 6 знаков после точки.

| Валюта | `stake`    | Выплата (gross) | `winAmount` (net) | Курс  | Очки       |
| ------ | ---------- | --------------- | ----------------- | ----- | ---------- |
| EUR    | 50.00      | 120.50          | 70.50             | 1.08  | 76.140000  |
| USD    | 10.00      | 35.50           | 25.50             | 1     | 25.500000  |
| THB    | 1000.00    | 2000.00         | 1000.00           | 0.031 | 31.000000  |
| BTC    | 0.01000000 | 0.02000000      | 0.01000000        | 95000 | 950.000000 |
| USD    | 10.00      | 0 (проигрыш)    | 0                 | 1     | 0.000000   |

Курсы в таблице — значения из `.env.example`, а не рыночные. Пример округления: при курсе
`EUR:1.08375` выигрыш `0.01` EUR даёт `0.0108375` → `0.010838`.

**Правила сумм:**

- `winAmount ≥ 0`; ноль — проигрыш или возврат без выигрыша, начисляется 0 очков; отрицательное
  значение отклоняется (`VALIDATION_FAILED`).
- `stake > 0` — в DTO и в БД (`CHECK chk_bets_stake_positive`).
- Суммы — десятичные строки: до 12 цифр до точки, после точки — не больше scale валюты из
  `CURRENCY_SCALES` (`USD:2,EUR:2,THB:2,BTC:8`). Лишние знаки — `DECIMAL_SCALE_EXCEEDED` (DLQ),
  молчаливого округления нет (DEC-056). JSON-числа не принимаются. Валюты нет в текущем
  `CURRENCY_SCALES` (её убрали из конфигурации, а событие отложено) — не больше 8 знаков, точности
  хранения `NUMERIC(20,8)` (DEC-070).
- Поддерживается ли валюта, решает снимок курсов, действовавший на `settledAt`, а не текущая
  конфигурация Worker: валюты нет в этом снимке — `UNSUPPORTED_CURRENCY` (DLQ), курс по умолчанию
  не подставляется. Событие, отложенное до удаления валюты из конфигурации, рассчитывается по
  снимку на свой `settledAt` (DEC-070).
- Очки хранятся с 6 знаками (`NUMERIC(20,6)`); очки ставки или итог игрока, которые туда не
  помещаются (≥ 10^14), — `SCORE_OUT_OF_RANGE`.

**Снимки курсов** (DEC-046):

- Конфигурация набора — `CURRENCY_RATES_USD` (курсы), `CURRENCY_SCALES` (точность сумм) и
  `CURRENCY_RATES_EFFECTIVE_FROM` (момент начала действия). Версия набора `rate_config_version` —
  SHA-256 (64 hex-символа) канонической записи: валюты по алфавиту `CODE:курс` через запятую, `@`
  и момент в ISO 8601 UTC, например `BTC:95000,EUR:1.08,THB:0.031,USD:1@2026-01-01T00:00:00.000Z`.
  Порядок валют в переменной и запись курса (`1.080`) на версию не влияют.
- Worker при старте регистрирует набор как снимок: одна транзакция под `pg_advisory_xact_lock` и
  уникальный индекс `(rate_config_version, currency)` (одновременный старт нескольких Worker не
  задваивает версию), до 5 попыток при временных ошибках БД.
  - Версия уже есть — её строки в БД сверяются с конфигурацией; расхождение — Worker не
    запускается.
  - Новая версия принимается, только если её `effective_from` строго позже последней
    зарегистрированной; иначе Worker не запускается с ошибкой `CURRENCY_RATES_EFFECTIVE_FROM must
be later than the latest registered snapshot…`.
  - Курс не меняется задним числом: если уже есть рассчитанные ставки с `settled_at` не раньше
    `effective_from` новой версии, Worker не запускается с ошибкой `CURRENCY_RATES_EFFECTIVE_FROM
… is not after bets that are already settled: N bet(s) settled at or after it, the latest at …`
    (DEC-069). Иначе такое же событие с тем же `settledAt`, обработанное после регистрации,
    получило бы другой курс, чем уже рассчитанное.
  - Регистрация берёт advisory-блокировку эксклюзивно, расчёт ставки — разделяемо от выбора курса
    до `COMMIT`: новая версия не появляется между выбором курса и записью ставки, а проверка видит
    ставки расчётов, которые шли во время старта.
  - Строки снимков не меняются и не удаляются: у роли Worker на таблицу только `SELECT` и
    `INSERT`.
- При старте Worker пишет info-лог с версией, `effective_from`, списком валют, признаком
  создания и предыдущей версией и выставляет метрику `currency_rate_config_info{version="<sha256>"}`
  = 1.
- Для settlement выбирается снимок с наибольшим `effective_from ≤ settledAt` (граница
  включительно), курс — строка валюты в той же версии. Курс берётся из истории снимков в БД, а
  не из конфигурации Worker, который обрабатывает событие (§28.3). Нет версии на `settledAt` —
  `RATE_SNAPSHOT_NOT_FOUND`, в версии нет валюты ставки — `UNSUPPORTED_CURRENCY` (обе PERMANENT,
  DLQ), без подстановки из другой версии.
- В ставке сохраняются курс (`exchange_rate_usd`) и версия снимка (`rate_config_version`);
  rollback списывает сохранённые `score_awarded` и курс не пересчитывает.

**Смена курсов:**

1. Задать новые `CURRENCY_RATES_USD` (для новой валюты — и её scale в `CURRENCY_SCALES`) и более
   поздний `CURRENCY_RATES_EFFECTIVE_FROM` — с явным `Z` или смещением, например
   `2027-01-01T00:00:00.000Z`. Момент должен быть позже последней рассчитанной ставки: надёжнее
   всего — момент в будущем.
2. Перезапустить Worker: он зарегистрирует новую версию (в логе — `Currency rate snapshot
registered`, метрика — новая `version`).
3. Старые версии остаются: события с `settledAt` раньше новой даты считаются по старым курсам, с
   `settledAt` от новой даты — по новым. Валюта, убранная из новой версии, для отложенных событий
   с ранним `settledAt` по-прежнему считается по старой версии.

**Состояния ставки и версии:**

```text
(нет ставки) ──bet.settled, betVersion 1──▶ SETTLED ──bet.rollback, betVersion 2──▶ ROLLED_BACK
```

`PENDING` существует только внутри транзакции settlement и снаружи не виден. Событие ставки
применяется, только если его `betVersion` ровно на 1 больше текущей версии ставки (DEC-047).

| Ситуация                                                    | Результат                                                                        |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Повтор события с тем же `eventId` и содержимым              | Дубликат: ACK без изменений                                                      |
| Тот же `eventId` с другим содержимым                        | `EVENT_ID_CONFLICT`, ничего не применяется, DLQ                                  |
| Settlement с неизвестным `playerId` (или `playerId` админа) | `PLAYER_NOT_FOUND`, пользователь не создаётся, DLQ (DEC-050)                     |
| Пропуск версии (`betVersion > current + 1`)                 | `BET_VERSION_GAP`: delayed retry; не дождались — DLQ                             |
| Rollback ещё не рассчитанной ставки                         | `BET_NOT_FOUND`: delayed retry; settlement пришёл — rollback применён, нет — DLQ |
| Устаревшая версия (`betVersion < current`)                  | `STALE_BET_VERSION`, DLQ, состояние не меняется                                  |
| Та же версия, другое событие                                | `BET_VERSION_CONFLICT`, DLQ, состояние не меняется                               |
| Следующая версия, но переход недопустим                     | `INVALID_STATE_TRANSITION`, DLQ                                                  |
| `playerId` rollback не совпадает со ставкой                 | `PLAYER_MISMATCH`, DLQ                                                           |
| Rollback рассчитанной ставки                                | `DEBIT` сохранённых очков, статус `ROLLED_BACK`                                  |

Повторный settlement, частичный rollback и повторное открытие ставки не поддерживаются (§27.2).

**Игроки и рейтинг:**

- Игрок — пользователь с ролью `PLAYER`. Регистрация создаёт пользователя и строку
  `player_scores` с `0.000000` в одной транзакции (DEC-045): в рейтинге все игроки, в том числе
  без единой ставки.
- `ADMIN` создаётся только командой `pnpm create-admin`, строки рейтинга не имеет и в рейтинг не
  входит; его `playerId` в событии — `PLAYER_NOT_FOUND`.
- `BLOCKED` действует только на IAM (вход, refresh, сессии): события заблокированного игрока
  обрабатываются, его строка остаётся в рейтинге (DEC-051).
- Сортировка: очки по убыванию, при равенстве — UUID игрока по возрастанию; место уникально
  (DEC-008).

Допущения по открытым вопросам §20 — в [DECISIONS.md, часть 2](DECISIONS.md#часть-2-открытые-вопросы-20),
решения v1.4 — в [части 4](DECISIONS.md#часть-4-решения-v14).

## 5. Event Contracts

Сервис принимает событие в двух форматах: расширенном контракте v1 технической документации
(§5, §27.1) и исходном формате из текста задания — без полей расширения (DEC-048). Денежные
значения — строки, не числа. UUID принимаются в любом регистре и приводятся к нижнему.

### `bet.settled`

```json
{
  "eventId": "f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e",
  "eventType": "bet.settled",
  "schemaVersion": 1,
  "betVersion": 1,
  "occurredAt": "2026-12-10T10:00:01.000Z",
  "betId": "8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01",
  "playerId": "550e8400-e29b-41d4-a716-446655440000",
  "currency": "EUR",
  "stake": "50.00",
  "winAmount": "70.50",
  "settledAt": "2026-12-10T10:00:00.000Z"
}
```

| Поле            | Тип     | Правило                                                                          |
| --------------- | ------- | -------------------------------------------------------------------------------- |
| `eventId`       | string  | UUID любой версии, кроме Nil и Max; ключ идемпотентности                         |
| `eventType`     | string  | Ровно `bet.settled`; совпадает с routing key сообщения                           |
| `schemaVersion` | integer | Версия JSON-контракта; поддерживается `1`, другая — `UNSUPPORTED_SCHEMA_VERSION` |
| `betVersion`    | integer | Версия события в жизненном цикле ставки: settlement — `1`; 1 … 2147483647        |
| `occurredAt`    | string  | ISO 8601 со смещением до ±15:59; не позже момента получения (допуск 5 мин)       |
| `betId`         | string  | UUID ставки                                                                      |
| `playerId`      | string  | UUID зарегистрированного пользователя с ролью `PLAYER`                           |
| `currency`      | string  | Три заглавные буквы; валюта есть в `CURRENCY_RATES_USD` и `CURRENCY_SCALES`      |
| `stake`         | string  | Десятичная строка > 0 без ведущих нулей, scale не больше, чем у валюты           |
| `winAmount`     | string  | Чистый выигрыш (net), десятичная строка ≥ 0, тот же формат                       |
| `settledAt`     | string  | ISO 8601; не позже `occurredAt` (допуск 5 мин); по нему выбирается снимок курсов |

### `bet.rollback`

```json
{
  "eventId": "9c31b7e3-56d0-4db6-9a20-6a8bdb9a0021",
  "eventType": "bet.rollback",
  "schemaVersion": 1,
  "betVersion": 2,
  "occurredAt": "2026-12-10T10:05:00.000Z",
  "betId": "8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01",
  "playerId": "550e8400-e29b-41d4-a716-446655440000"
}
```

| Поле            | Тип     | Правило                                         |
| --------------- | ------- | ----------------------------------------------- |
| `eventId`       | string  | UUID, кроме Nil и Max; ключ идемпотентности     |
| `eventType`     | string  | Ровно `bet.rollback`                            |
| `schemaVersion` | integer | `1`                                             |
| `betVersion`    | integer | Следующая версия ставки: после settlement — `2` |
| `occurredAt`    | string  | ISO 8601 со смещением до ±15:59; не в будущем   |
| `betId`         | string  | UUID рассчитанной ставки                        |
| `playerId`      | string  | UUID; должен совпадать с игроком ставки         |

Денежных полей в rollback нет: компенсация берётся из ставки, сохранённой при settlement.
Схемы обоих событий — в Swagger (`BetSettledEventDto`, `BetRollbackEventDto`).

### Исходный формат задания

Payload — только бизнес-поля, как в тексте задания:

```json
{
  "betId": "8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01",
  "playerId": "550e8400-e29b-41d4-a716-446655440000",
  "currency": "EUR",
  "stake": "50.00",
  "winAmount": "70.50",
  "settledAt": "2026-12-10T10:00:00.000Z"
}
```

| Поле            | Откуда                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------- |
| `eventId`       | Свойство AMQP `message_id`; обязательно, UUID, иначе `VALIDATION_FAILED` (DLQ)              |
| `eventType`     | Routing key сообщения                                                                       |
| `betVersion`    | AMQP-заголовок `x-bet-version`; обязателен (положительное целое), иначе `VALIDATION_FAILED` |
| `schemaVersion` | Отсутствует: в `processed_events.schema_version` — `NULL`                                   |
| `occurredAt`    | Свойство `timestamp` (секунды Unix); если его нет — время получения                         |

`betId` не может быть идентификатором события: у одной ставки их несколько. Формат определяется
по payload: есть хотя бы одно поле расширения (`eventId`, `eventType`, `schemaVersion`,
`betVersion`, `occurredAt`) — это расширенный формат, и тогда обязательны все; значения по
умолчанию не подставляются. В логе обработки формат — поле `contract` (`extended`, `original`).

### Сообщение AMQP и порядок

| Свойство                  | Значение                                                                |
| ------------------------- | ----------------------------------------------------------------------- |
| Exchange / routing key    | `bet.events` / `bet.settled` или `bet.rollback`                         |
| `content_type`            | `application/json`                                                      |
| `delivery_mode`           | 2 (persistent)                                                          |
| `message_id`              | `eventId`                                                               |
| `timestamp`               | `occurredAt` в секундах Unix                                            |
| `correlation_id`          | идентификатор цепочки обработки; Producer по умолчанию ставит `eventId` |
| заголовок `traceparent`   | W3C Trace Context; `traceId` из него попадает в логи                    |
| заголовок `x-bet-version` | `betVersion` (для исходного формата — обязателен)                       |

Producer обязан публиковать события одной ставки в порядке их версий в один exchange
`bet.events` (DEC-047): сервис хранит этот порядок одной очередью и одним активным consumer'ом,
а нарушения, вызванные retry и redelivery, исправляет проверкой `betVersion`. Заголовки,
которые ставит сам сервис (`x-retry-attempt`, `x-error-code`, …), — в
[разделе 7](#7-rabbitmq-topology).

## 6. Database Schema

Схема — `prisma/schema.prisma`, миграции — `prisma/migrations`. Все внешние ключи —
`ON DELETE RESTRICT ON UPDATE RESTRICT`: пользователя со ставками удалить нельзя.

### `users` — пользователи

| Колонка                    | Тип            | Описание                                                                          |
| -------------------------- | -------------- | --------------------------------------------------------------------------------- |
| `id`                       | `UUID` PK      | `gen_random_uuid()`; это же `playerId` в событиях и рейтинге                      |
| `email`                    | `VARCHAR(320)` | UNIQUE; `CHECK chk_users_email_normalized`: нижний регистр, без пробелов по краям |
| `password_hash`            | `VARCHAR(255)` | Argon2id; в API и логи не попадает                                                |
| `role`                     | `user_role`    | `PLAYER` (по умолчанию) или `ADMIN`                                               |
| `status`                   | `user_status`  | `ACTIVE` (по умолчанию) или `BLOCKED`                                             |
| `email_verified_at`        | `TIMESTAMPTZ`  | Не заполняется: подтверждения email нет (DEC-055)                                 |
| `created_at`, `updated_at` | `TIMESTAMPTZ`  | Служебные отметки                                                                 |

### `auth_sessions` и `refresh_tokens` — сессии

| Таблица          | Колонки                                                                                                                                                                | Назначение                                                                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `auth_sessions`  | `id`, `user_id` FK → `users`, `created_at`, `last_used_at`, `expires_at`, `revoked_at`, `user_agent`, `ip_address`                                                     | Сессия входа; `logout` и блокировка заполняют `revoked_at`                                                                            |
| `refresh_tokens` | `id`, `session_id` FK → `auth_sessions`, `token_hash` UNIQUE, `family_id`, `expires_at`, `used_at`, `revoked_at`, `replaced_by_id` FK → `refresh_tokens`, `created_at` | Только SHA-256 токена (`CHECK` на 64 hex); rotation связывает токены `replaced_by_id`, reuse detection отзывает `family_id` (DEC-053) |

### `rate_limit_counters` и `login_attempts` — общие лимиты API

Миграция `20261211000100_shared_rate_limits` (DEC-066). `rate_limit_counters` (PK `key`,
`throttler`): счётчик фиксированного окна throttler. `login_attempts` (PK `attempt_key`): неудачные
входы по паре «email + IP клиента»; ключ — SHA-256 нормализованного email и IP (`CHECK` на 64
hex), сами адреса не хранятся. Миграция `20261211120000_login_attempts_per_client` перевела ключ
с одного email на пару и очистила прежние счётчики (DEC-071). Время — `NOW()` базы; истёкшие
строки удаляет API не чаще раза в минуту пачками по 1000.

### `bets` — состояние ставки

| Колонка                    | Тип                 | Описание                                              |
| -------------------------- | ------------------- | ----------------------------------------------------- |
| `bet_id`                   | `UUID` PK           | Идентификатор ставки                                  |
| `player_id`                | `UUID` FK → `users` | Игрок                                                 |
| `currency`                 | `VARCHAR(3)`        | Валюта, `CHECK (currency ~ '^[A-Z]{3}$')`             |
| `stake`                    | `NUMERIC(20,8)`     | Сумма ставки, `CHECK chk_bets_stake_positive` (`> 0`) |
| `win_amount`               | `NUMERIC(20,8)`     | Чистый выигрыш, `>= 0`                                |
| `exchange_rate_usd`        | `NUMERIC(20,10)`    | Курс, применённый при settlement, `> 0`               |
| `rate_config_version`      | `VARCHAR(64)`       | Версия снимка курсов, по которой посчитаны очки       |
| `score_awarded`            | `NUMERIC(20,6)`     | Начисленные очки, `>= 0`                              |
| `status`                   | `bet_status`        | `PENDING`, `SETTLED`, `ROLLED_BACK`                   |
| `bet_version`              | `INTEGER`           | Версия последнего применённого события ставки, `> 0`  |
| `settled_at`               | `TIMESTAMPTZ`       | Время расчёта из события                              |
| `created_at`, `updated_at` | `TIMESTAMPTZ`       | Служебные отметки                                     |

`CHECK chk_bets_settlement_data`: у ставки не в статусе `PENDING` обязательны курс, версия
снимка, очки и `settled_at`. Индекс `idx_bets_player_id`.

### `score_ledger` — журнал начислений и списаний (append-only)

| Колонка      | Тип                                    | Описание                                                  |
| ------------ | -------------------------------------- | --------------------------------------------------------- |
| `id`         | `UUID` PK                              | `gen_random_uuid()`                                       |
| `player_id`  | `UUID` FK → `users`                    | Игрок                                                     |
| `bet_id`     | `UUID` FK → `bets`                     | Ставка                                                    |
| `event_id`   | `UUID` UNIQUE, FK → `processed_events` | Событие, создавшее запись                                 |
| `type`       | `ledger_entry_type`                    | `CREDIT` или `DEBIT`                                      |
| `amount`     | `NUMERIC(20,6)`                        | Положительная величина, `>= 0`; направление задаёт `type` |
| `created_at` | `TIMESTAMPTZ`                          | Время записи                                              |

`UNIQUE (bet_id, type)` — одно начисление и одно списание на ставку. Индекс
`idx_score_ledger_player_history (player_id, created_at)`. Записи не меняются и не удаляются:
у роли Worker на журнал есть только `INSERT` (DEC-061).

### `player_scores` — текущие очки для рейтинга

| Колонка       | Тип                     | Описание                                           |
| ------------- | ----------------------- | -------------------------------------------------- |
| `player_id`   | `UUID` PK, FK → `users` | Игрок; строка создаётся при регистрации            |
| `total_score` | `NUMERIC(20,6)`         | Сумма `CREDIT − DEBIT`, `CHECK (total_score >= 0)` |
| `updated_at`  | `TIMESTAMPTZ`           | Последнее изменение                                |

Индекс `idx_player_scores_leaderboard (total_score DESC, player_id ASC)` — для топа и подсчёта
позиции. Агрегат — проекция журнала: сверка и пересчёт — `pnpm reconcile`
([раздел 11](#11-database-migrations)).

### `processed_events` — inbox

| Колонка          | Тип           | Описание                                                   |
| ---------------- | ------------- | ---------------------------------------------------------- |
| `event_id`       | `UUID` PK     | Идентификатор события, бизнес-эффект которого зафиксирован |
| `event_type`     | `VARCHAR(50)` | `bet.settled` или `bet.rollback` (`CHECK`)                 |
| `payload_hash`   | `CHAR(64)`    | SHA-256 канонических бизнес-полей события, NOT NULL        |
| `schema_version` | `INTEGER`     | `schemaVersion`; `NULL` у исходного формата                |
| `bet_id`         | `UUID`        | Ставка события; индекс `idx_processed_events_bet_id`       |
| `bet_version`    | `INTEGER`     | `betVersion` события, `> 0`                                |
| `processed_at`   | `TIMESTAMPTZ` | Время обработки                                            |

Строка появляется в той же транзакции, что и бизнес-изменения; при откате, retry или отказе её
нет. Отпечаток считается по бизнес-полям в каноническом виде: `50.00` и `50`, `13:00+03:00` и
`10:00Z` дают один отпечаток; `occurredAt` в него не входит — это время публикации (DEC-040,
DEC-048).

### `currency_rate_snapshots` — снимки курсов

| Колонка               | Тип              | Описание                                                          |
| --------------------- | ---------------- | ----------------------------------------------------------------- |
| `id`                  | `UUID` PK        | `gen_random_uuid()`                                               |
| `rate_config_version` | `VARCHAR(64)`    | Версия снимка (SHA-256); `UNIQUE (rate_config_version, currency)` |
| `currency`            | `VARCHAR(3)`     | Валюта, `CHECK ^[A-Z]{3}$`                                        |
| `rate_to_usd`         | `NUMERIC(20,10)` | Курс, `> 0`; для USD — ровно 1 (`CHECK`)                          |
| `effective_from`      | `TIMESTAMPTZ`    | Начало действия снимка                                            |
| `created_at`          | `TIMESTAMPTZ`    | Время регистрации                                                 |

Индекс `idx_currency_rate_snapshots_currency_effective (currency, effective_from DESC)`. Строки
только добавляются.

### `event_diagnostics` и `admin_audit_log` — диагностика и аудит

| Таблица             | Колонки                                                                                                                                                             | Назначение                                                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `event_diagnostics` | `event_id`, `event_type`, `bet_id`, `player_id`, `correlation_id`, `stage`, `routing_key`, `queue`, `attempt`, `redelivered`, `error_code`, `message`, `created_at` | Этапы пути события: `PUBLISH_ACCEPTED`, `PUBLISH_FAILED`, `UNROUTABLE`, `PROCESSING_SUCCEEDED`, `PROCESSING_FAILED`, `DUPLICATE`, `RETRY_SCHEDULED`, `DEAD_LETTERED` (`CHECK`). Worker удаляет записи старше `EVENT_DIAGNOSTICS_RETENTION_HOURS` |
| `admin_audit_log`   | `actor_id` FK → `users`, `actor`, `action`, `target`, `reason`, `request_id`, `details` (JSONB), `created_at`                                                       | Действия администратора и операторов: блокировка, dev-tools, rebuild рейтинга. Только добавляется                                                                                                                                                |

### Роли PostgreSQL

Миграции применяет владелец схемы. API и Worker работают под разными ролями без DDL (DEC-061),
права выдают миграции `20261210170000_v1_4_users_rates_ordering`,
`20261211000100_shared_rate_limits` и `20261211130000_player_scores_api_zero_row`:

| Роль                       | Права                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tournament_api_access`    | `users`, `auth_sessions`, `refresh_tokens` — `SELECT, INSERT, UPDATE`; `rate_limit_counters`, `login_attempts` — `SELECT, INSERT, UPDATE, DELETE`; `player_scores` — `SELECT` и `INSERT` только колонки `player_id` (нулевая строка регистрации, DEC-074); `bets`, `score_ledger`, `processed_events`, `currency_rate_snapshots` — `SELECT`; `event_diagnostics`, `admin_audit_log` — `SELECT, INSERT` |
| `tournament_worker_access` | `users` — `SELECT`; `bets`, `player_scores` — `SELECT, INSERT, UPDATE`; `score_ledger`, `processed_events`, `currency_rate_snapshots`, `admin_audit_log` — `SELECT, INSERT`; `event_diagnostics` — `SELECT, INSERT, DELETE`                                                                                                                                                                            |

Роль v1.0 `tournament_app_access` прав больше не имеет.

## 7. RabbitMQ Topology

Топологию объявляет Worker при каждом подключении к брокеру (операции идемпотентны,
`apps/api/src/infrastructure/rabbitmq/rabbitmq.topology.ts`); API и CLI её только проверяют
([пользователи и права](#пользователи-и-права)). Устройство — DEC-049.

| Объект                | Тип                  | Параметры                                                              | Привязка                                      |
| --------------------- | -------------------- | ---------------------------------------------------------------------- | --------------------------------------------- |
| `bet.events`          | exchange `topic`     | durable                                                                | —                                             |
| `bet.events.queue`    | queue (classic)      | durable, `x-single-active-consumer`, `x-dead-letter-exchange: bet.dlx` | `bet.events` / `bet.settled`, `bet.rollback`  |
| `bet.retry`           | exchange `direct`    | durable                                                                | —                                             |
| `bet.retry.5s.queue`  | queue, без consumers | durable, `x-message-ttl: 5000`, `x-dead-letter-exchange: bet.events`   | `bet.retry` / `retry.5s`                      |
| `bet.retry.30s.queue` | queue, без consumers | то же, TTL 30000                                                       | `bet.retry` / `retry.30s`                     |
| `bet.retry.2m.queue`  | queue, без consumers | то же, TTL 120000                                                      | `bet.retry` / `retry.2m`                      |
| `bet.dlx`             | exchange `direct`    | durable                                                                | —                                             |
| `bet.settled.dlq`     | queue (classic)      | durable                                                                | `bet.dlx` / `failed.settled`, `bet.settled`   |
| `bet.rollback.dlq`    | queue (classic)      | durable                                                                | `bet.dlx` / `failed.rollback`, `bet.rollback` |

Retry-очереди создаются по значениям `RABBITMQ_RETRY_DELAYS_MS`: имя содержит задержку
(`bet.retry.<задержка>.queue`), поэтому смена задержки создаёт новую очередь.

```text
bet.events (topic)
  └── bet.settled, bet.rollback → bet.events.queue (один активный consumer, prefetch 1)

временная ошибка (RETRYABLE), попытки не исчерпаны
  → копия в bet.retry с ключом retry.<задержка>, заголовок CC = исходный routing key
  → bet.retry.<задержка>.queue → по истечении TTL → bet.events → bet.events.queue

PostgreSQL или публикация недоступны
  → consumer на паузе, сообщение возвращается в очередь без расхода попытки

постоянная ошибка, бизнес-конфликт или исчерпанные попытки
  → явная публикация копии в bet.dlx с ключом failed.<тип> и заголовками ошибки
  → bet.settled.dlq или bet.rollback.dlq; затем ACK оригинала
```

Надёжность доставки:

- durable exchanges и очереди, persistent-сообщения, publisher confirms;
- каждая публикация — с флагом `mandatory`: если ни одна очередь её не приняла, публикация
  завершается ошибкой, а не теряется молча (DEC-038);
- manual ACK после COMMIT; события обрабатываются строго последовательно, защита в двух местах
  (DEC-049): `RABBITMQ_PREFETCH` принимает только 1 (другое значение — ошибка при старте), а
  consumer сам выполняет сообщения подписки по одному в порядке доставки, даже если брокер передал
  больше одного неподтверждённого (повторная доставка после переподключения). E2E-тест
  отправляет 300 пар settlement → rollback подряд: ни один rollback не уходит в повтор
  (`event-ordering.e2e-spec.ts`). `x-single-active-consumer` оставляет у очереди один активный
  consumer;
- delayed retry: задержки `RABBITMQ_RETRY_DELAYS_MS` (по умолчанию 5 с, 30 с, 2 мин), их число —
  лимит повторов, на каждую задержку — своя TTL-очередь `bet.retry.<метка>.queue`; оригинал подтверждается только после подтверждения копии брокером;
  бесконечного `nack(requeue=true)` нет;
- DLQ: копия публикуется явно с метаданными и publisher confirm; если явная публикация не
  удалась, сообщение уходит через DLX очереди (`reject` без requeue);
- PostgreSQL или публикация копии недоступны — попытка не расходуется, consumer на паузе до
  восстановления (DEC-037);
- брокер отменил подписку — топология объявляется заново, подписка повторяется с задержкой
  1–30 с (DEC-039); переподключение каждые 2 с;
- при остановке consumer отменяется, начатая обработка завершается, неподтверждённые сообщения
  брокер доставит повторно.

Заголовки, которые ставит сервис:

| Заголовок                | Когда                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `x-retry-attempt`        | Номер попытки у копии для повтора и у копии в DLQ                                       |
| `x-last-error-code`      | Код ошибки, из-за которой сообщение ушло на повтор                                      |
| `x-original-routing-key` | Исходный routing key (`bet.settled`, `bet.rollback`) у копий для повтора и DLQ          |
| `CC`                     | Исходный routing key у копии для повтора: по нему RabbitMQ возвращает её в `bet.events` |
| `x-error-code`           | Код ошибки у копии в DLQ                                                                |
| `x-error-category`       | `RETRYABLE`, `PERMANENT` или `BUSINESS_CONFLICT` у копии в DLQ                          |
| `x-failed-at`            | Момент отправки в DLQ, ISO 8601                                                         |
| `x-event-id`             | `eventId` у копии в DLQ                                                                 |
| `x-publish-id`           | Новый UUID при каждой публикации: связывает возврат брокера с публикацией (DEC-038)     |
| `x-redrive-count`        | Сколько раз сообщение возвращали из DLQ командой `pnpm dlq:redrive` (DEC-041)           |

Масштабирование за пределы одного consumer'а — партиции по `betId` (consistent hash exchange, по
consumer'у на партицию): события одной ставки остаются в одной партиции (DEC-049).

### Пользователи и права

У API, Worker и CLI свои пользователи RabbitMQ с минимальными правами (§31.4, DEC-067). Права на
vhost `/` описаны только в `infrastructure/rabbitmq/permissions.json` (регулярные выражения имён с
якорями `^…$`):

| Пользователь (по умолчанию) | Процесс                                 | configure                                                                                    | write        | read                                  |
| --------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------- | ------------ | ------------------------------------- |
| `tournament_api`            | API                                     | —                                                                                            | `bet.events` | —                                     |
| `tournament_worker`         | Worker                                  | `bet.events`, `bet.retry`, `bet.dlx`, `bet.events.queue`, `bet.retry.<метка>.queue`, обе DLQ | то же        | то же без DLQ                         |
| `tournament_cli`            | CLI: `dlq:redrive`, `publish:*`, `seed` | —                                                                                            | `bet.events` | `bet.settled.dlq`, `bet.rollback.dlq` |

- Пользователей и права создаёт и обновляет одноразовый сервис `rabbitmq-users`
  (`infrastructure/rabbitmq/users.mjs`, management API) при каждом `docker compose up`, когда
  брокер здоров. Пароли берутся из `.env`, значений по умолчанию у них нет. Пароль не задан,
  пароль процесса короче 12 символов или содержит символы вне `[A-Za-z0-9._~-]` (он входит в
  `amqp://`-адрес), имена пользователей совпадают — сервис завершается с ошибкой, и `api` и
  `worker` не запускаются. Пароли в вывод не попадают.
- Администратор брокера (`RABBITMQ_DEFAULT_USER`) нужен только management UI и `rabbitmq-users`;
  приложение им не входит. Брокер создаёт его только при первом запуске с пустым томом
  `rabbitmq_data`.
- Топологию объявляет только Worker (`RabbitMQModule.forWorker()`, режим `declare`), и только он
  потребляет сообщения. API и CLI (`forApi()`, `forCli()`, режим `verify`) пассивно проверяют
  один exchange `bet.events`: RabbitMQ 4.3.8 отвечает 403 на пассивную проверку ресурса, на
  который у пользователя нет прав. Пока Worker не объявил топологию, публикации API (dev-tools)
  ждут не дольше своего таймаута и отклоняются (причина — в логе API и в `checks.rabbitmq`
  readiness); готовность API от брокера не зависит (DEC-073).
- В Docker Compose `RABBITMQ_URL` у каждого процесса свой, команды с RabbitMQ запускает сервис
  `cli` ([раздел 10](#вариант-2-всё-в-docker-compose)). С хоста API и Worker читают один `.env`: в
  нём пользователь Worker-а, его прав хватает обоим; `dlq:redrive` с хоста — под пользователем
  CLI ([раздел 15](#как-вернуть-события-из-dlq)).

Ограничения прав — [раздел 16](#16-known-limitations).

## 8. API Documentation

Swagger UI: http://localhost:3000/api/docs, OpenAPI JSON: http://localhost:3000/api/docs-json
(включается `SWAGGER_ENABLED`). Точные схемы запросов и ответов — в Swagger; ниже — назначение,
доступ и ошибки. Формат ошибок — [раздел 15](#ошибки-http).

Общие правила:

- Identity пользователя — только из проверенного access token: claim `sub` = `users.id`
  (DEC-052). `playerId` в body, query или заголовке не доказывает владение.
- Access token — `Authorization: Bearer <jwt>`, HS256, срок `JWT_ACCESS_TTL_SECONDS` (900 с),
  claims `sub`, `role`, `sid` (id строки `auth_sessions`), `jti`, `iss`, `aud`, `iat`, `exp`.
  Подпись и claims проверяются без БД: токена нет — `401 AUTHENTICATION_REQUIRED`, срок истёк —
  `401 ACCESS_TOKEN_EXPIRED`, остальное (в том числе `sid` отсутствует, не UUID или nil-UUID) —
  `401 INVALID_ACCESS_TOKEN`. Токены без `sid` недействительны: клиент делает refresh.
- Затем глобальный `JwtAuthGuard` на каждом запросе проверяет сессию одним запросом по первичным
  ключам `auth_sessions` JOIN `users`, без кеша (DEC-065). Отказы по порядку: сессии нет или она
  чужая — `401 INVALID_ACCESS_TOKEN`; пользователь не `ACTIVE` — `403 ACCOUNT_BLOCKED`; сессия
  отозвана или истекла — `401 SESSION_REVOKED`; роль в БД не та, что в токене, — `403 ROLE_CHANGED`.
  `RolesGuard` берёт роль, сверенную с БД. Поэтому logout, logout-all, блокировка и смена роли
  действуют сразу на все маршруты, включая лидерборд и dev-tools. БД недоступна — защищённые
  маршруты отвечают `503` (fail closed).
- Refresh token — 32 случайных байта в base64url, в БД только SHA-256; передаётся только в cookie
  `AUTH_COOKIE_NAME` (`refresh_token`): `HttpOnly`, `Secure` (`AUTH_COOKIE_SECURE`), `SameSite`
  (`AUTH_COOKIE_SAME_SITE`), `Path=/api/v1/auth`; в JSON не возвращается.
- Запросы, которые аутентифицирует refresh cookie (`refresh`, `logout`), требуют заголовок
  `X-CSRF-Protection: 1`; если клиент передал `Origin`, он должен быть из `CORS_ORIGINS`, иначе
  `403 CSRF_REJECTED` (DEC-053).
- `register` и `login` cookie не требуют, но выставляют её, поэтому вход с чужого сайта закрыт
  отдельно (login CSRF, DEC-072): переданный `Origin` должен быть из `CORS_ORIGINS`, иначе
  `403 CSRF_REJECTED`. Запрос без `Origin` (curl, серверный клиент) принимается.
- CORS — только origins из `CORS_ORIGINS`, с credentials; `*` не используется.
- `X-Request-Id` необязателен: принимается, если соответствует `^[\w.:-]{1,128}$`, иначе
  генерируется; возвращается в ответе и в поле `requestId` ошибок, в том числе отказов до
  маршрута (`413`, `415`, неверный JSON).
- Тело запроса — только JSON (`Content-Type: application/json`). Тело другого типа, в том числе
  то, что HTML-форма отправляет без preflight (`application/x-www-form-urlencoded`,
  `multipart/form-data`, `text/plain`), отклоняется `415 UNSUPPORTED_MEDIA_TYPE` до разбора и до
  маршрута (DEC-072). Размер — не больше `HTTP_BODY_LIMIT` (`100kb`), лишние поля DTO
  отклоняются.

### Аутентификация — `/api/v1/auth`

| Method | Endpoint                  | Доступ                | Назначение                                                                                                                                                                 | Ошибки                                                                                                                                                                                                                                                            |
| ------ | ------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/v1/auth/register`   | анонимно              | Регистрация `PLAYER`: пользователь, строка рейтинга с нулём и первая сессия в одной транзакции; `201` `{user: {id, email, role}, accessToken, expiresIn}` и refresh cookie | 400 `VALIDATION_ERROR`, 403 `CSRF_REJECTED` (чужой `Origin`), 409 `EMAIL_ALREADY_REGISTERED`, 413 `PAYLOAD_TOO_LARGE`, 415 `UNSUPPORTED_MEDIA_TYPE` (тело не JSON), 429 `RATE_LIMITED`                                                                            |
| POST   | `/api/v1/auth/login`      | анонимно              | Вход: новая сессия; `200`, ответ как у регистрации                                                                                                                         | 401 `INVALID_CREDENTIALS` (без указания, есть ли email), 403 `ACCOUNT_BLOCKED` (только после верного пароля) или `CSRF_REJECTED` (чужой `Origin`), 415 `UNSUPPORTED_MEDIA_TYPE` (тело не JSON), 429 `RATE_LIMITED` или `LOGIN_TEMPORARILY_LOCKED` с `Retry-After` |
| POST   | `/api/v1/auth/refresh`    | refresh cookie + CSRF | Rotation под `SELECT … FOR UPDATE`: новый access token и новый refresh cookie; `200`, ответ как у регистрации                                                              | 401 `INVALID_REFRESH_TOKEN`, `REFRESH_TOKEN_REUSED` (family и сессия отозваны), 403 `CSRF_REJECTED`, `ACCOUNT_BLOCKED`, 429 `RATE_LIMITED`                                                                                                                        |
| POST   | `/api/v1/auth/logout`     | refresh cookie + CSRF | Отзыв текущей сессии и её refresh tokens; cookie очищается; `204`, повтор безопасен                                                                                        | 403 `CSRF_REJECTED`                                                                                                                                                                                                                                               |
| POST   | `/api/v1/auth/logout-all` | Bearer                | Отзыв всех сессий пользователя; `204`                                                                                                                                      | 401                                                                                                                                                                                                                                                               |
| GET    | `/api/v1/auth/me`         | Bearer                | Текущий пользователь: `id`, `email`, `role`, `status`, `createdAt`                                                                                                         | 401                                                                                                                                                                                                                                                               |

Email нормализуется (нижний регистр, без пробелов по краям), пароль — от 12 до 128 символов,
хешируется Argon2id (m=19456, t=2, p=1); пароль и хеш не логируются и не возвращаются. Ответы с
токенами — `Cache-Control: no-store`. `register`, `login` и
`refresh` ограничены `AUTH_RATE_LIMIT_MAX_ATTEMPTS` запросами за `AUTH_RATE_LIMIT_TTL_SECONDS`
(`429`, заголовок `Retry-After`). Неудачные входы считаются по паре «email + IP клиента»: после
`AUTH_LOGIN_MAX_FAILURES` неудач подряд вход по этому email с этого адреса блокируется на
`AUTH_LOGIN_LOCKOUT_SECONDS`, а владелец с другого адреса входит как обычно — чужие неверные
пароли не закрывают ему вход (DEC-071). Успешный вход сбрасывает счётчик своего адреса. Счётчики
хранятся в PostgreSQL и общие для всех экземпляров API (DEC-066). Повторное предъявление
использованного refresh token отзывает всю его семью и сессию: нужен новый вход.

### `GET /api/v1/leaderboard`

|                         |                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Authorization`         | Обязателен: `Bearer <access token>`; текущий игрок — `sub`. Исключение — тестовый режим исходного контракта (ниже)                                                                   |
| Заголовок `X-Player-Id` | Необязателен; если передан — должен совпадать с `sub`, иначе `403 PLAYER_ID_MISMATCH`. При `LEADERBOARD_REQUIRE_PLAYER_HEADER=true` обязателен (совместимость с исходным контрактом) |
| 200                     | `{ top, currentPlayer }`                                                                                                                                                             |
| 400                     | `VALIDATION_ERROR`: `X-Player-Id` не UUID (`reason` `INVALID_UUID`) или отсутствует при `LEADERBOARD_REQUIRE_PLAYER_HEADER=true` (`REQUIRED`)                                        |
| 401                     | `AUTHENTICATION_REQUIRED`, `INVALID_ACCESS_TOKEN`, `ACCESS_TOKEN_EXPIRED`, `SESSION_REVOKED`                                                                                         |
| 403                     | `PLAYER_ID_MISMATCH` (в том числе для `ADMIN`), `ACCOUNT_BLOCKED`, `ROLE_CHANGED`                                                                                                    |
| 500                     | `DATA_INTEGRITY_ERROR` — у игрока `PLAYER` нет строки `player_scores` (нарушен инвариант регистрации)                                                                                |
| 503                     | `SERVICE_UNAVAILABLE` — PostgreSQL недоступен или запрос не уложился в таймаут базы                                                                                                  |

**Тестовый режим исходного контракта.** Задание вызывает рейтинг одним заголовком `X-Player-Id`,
без токена. Такой вызов работает только в явно включённом тестовом режиме:
`LEADERBOARD_PLAYER_HEADER_TEST_MODE=true` при `NODE_ENV`, отличном от `production`. С
`production` API не запускается (`"LEADERBOARD_PLAYER_HEADER_TEST_MODE" must be false when
NODE_ENV=production…`). В тестовом режиме запрос без `Authorization` с `X-Player-Id` получает
рейтинг, где `currentPlayer` — этот игрок; запрос с токеном проверяется как обычно; без токена и
без заголовка — `401 AUTHENTICATION_REQUIRED`. При старте API пишет предупреждение `Leaderboard
test mode is on…`. В Docker Compose:

```bash
API_NODE_ENV=development LEADERBOARD_PLAYER_HEADER_TEST_MODE=true docker compose up -d
curl -s http://localhost:3000/api/v1/leaderboard -H "X-Player-Id: <id игрока>"
```

Заголовок в этом режиме ничего не доказывает: любой клиент видит позицию любого игрока. Поэтому
режим только для проверки исходного контракта и выключен по умолчанию (DEC-076).

Ответ 200:

| Поле                     | Тип            | Описание                                                              |
| ------------------------ | -------------- | --------------------------------------------------------------------- |
| `top`                    | array          | До 100 игроков `PLAYER`: очки по убыванию, при равенстве — UUID       |
| `top[].rank`             | integer        | Место, начиная с 1                                                    |
| `top[].playerId`         | string         | UUID игрока                                                           |
| `top[].score`            | string         | Очки, 6 знаков после точки                                            |
| `currentPlayer`          | object \| null | Текущий игрок; `null` для `ADMIN` и для `sub`, которого нет в `users` |
| `currentPlayer.playerId` | string         | UUID                                                                  |
| `currentPlayer.rank`     | integer        | Место среди всех игроков, включая игроков с нулём                     |
| `currentPlayer.score`    | string         | Очки                                                                  |

Обе части ответа читаются в одной read-only транзакции `REPEATABLE READ` и отражают один снимок
данных. Игрок `BLOCKED` в рейтинге остаётся (DEC-051).

### Администрирование пользователей — `/api/v1/admin`

| Method | Endpoint                          | Доступ  | Назначение                                                                                        |
| ------ | --------------------------------- | ------- | ------------------------------------------------------------------------------------------------- |
| POST   | `/api/v1/admin/users/:id/block`   | `ADMIN` | Блокировка: статус `BLOCKED`, отзыв всех сессий и refresh tokens; тело `{ "reason": "…" }`; аудит |
| POST   | `/api/v1/admin/users/:id/unblock` | `ADMIN` | Разблокировка: статус `ACTIVE`; тело `{ "reason": "…" }`; аудит                                   |

`reason` — 1–500 символов. Ответ `200` `{ user, changed, revokedSessions }`: `changed: false` —
статус уже был таким, сессии не трогались. `PLAYER` получает `403 FORBIDDEN`, неизвестный
пользователь — `404 USER_NOT_FOUND`, блокировка самого себя — `409 CONFLICT`. Администратор
перепроверяется по базе (активный `ADMIN`) в той же транзакции. Блокировка отзывает сессии:
access token заблокированного пользователя не действует уже на следующем запросе (DEC-065).

### Dev-tools — `/api/v1/dev-tools`

Только `ADMIN` и только при `DEV_TOOLS_ENABLED=true`. При `false` (по умолчанию при
`NODE_ENV=production`) любой путь `/api/v1/dev-tools/*` отвечает `404 NOT_FOUND` ещё до проверки
JWT, как несуществующий маршрут. Лимит — 60 запросов в минуту с одного IP (`429 RATE_LIMITED`).
Сессия и роль сверяются с БД на каждом запросе, как везде; публикация пишется в
`admin_audit_log`. Ответы не содержат паролей, хешей и токенов (DEC-058).

| Method | Endpoint                                     | Назначение                                                                                                                                                                                                                                                        |
| ------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/v1/dev-tools/events/settled`           | Опубликовать `bet.settled` через `BetEventProducer` (тот же, что у CLI). Тело — payload события как есть (любой JSON-объект, до Worker не валидируется); `messageId` — его `eventId`, если это UUID. Ответ `{routingKey, status, eventId, correlationId, error?}` |
| POST   | `/api/v1/dev-tools/events/rollback`          | Опубликовать `bet.rollback`, так же                                                                                                                                                                                                                               |
| POST   | `/api/v1/dev-tools/events/batch`             | `{events: [{type, payload}]}` — по порядку, не больше `DEV_TOOLS_BATCH_MAX` (иначе `400`, `reason` `ARRAY_MAX_SIZE`); ответ — `total`, `accepted`, `failed`, `unroutable`, `results`                                                                              |
| GET    | `/api/v1/dev-tools/events`                   | Последние события по `event_diagnostics`; `?eventId`, `betId`, `limit`                                                                                                                                                                                            |
| GET    | `/api/v1/dev-tools/events/:eventId`          | `{eventId, diagnostics, processed, ledger}`: этапы, строка `processed_events`, записи журнала; `404 EVENT_NOT_FOUND`                                                                                                                                              |
| GET    | `/api/v1/dev-tools/bets`                     | Ставки: статус, версия, курс, версия снимка, очки; `?playerId`, `status`, `limit`, `offset`                                                                                                                                                                       |
| GET    | `/api/v1/dev-tools/players/:playerId/ledger` | Журнал игрока; `?limit`, `offset`; `404 USER_NOT_FOUND`                                                                                                                                                                                                           |
| GET    | `/api/v1/dev-tools/users`                    | Пользователи: `id`, `email`, `role`, `status`, даты; `?role`, `status`, `search`, `limit`, `offset`                                                                                                                                                               |

Страница — `limit` до 100 (по умолчанию 50).

Статус публикации — `PUBLISH_ACCEPTED` (брокер подтвердил), `PUBLISH_FAILED` или `UNROUTABLE`.
Это не результат обработки: Worker обрабатывает событие позже, его этапы видны в
`GET …/events/:eventId` (§29.2). Dev-tools не меняют `player_scores` и не дают произвольного
SQL.

### Служебные endpoints

| Endpoint            | Процесс и порт          | Назначение                                                                                                                                                                                                                        |
| ------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health/live`  | API :3000, Worker :3002 | Процесс жив: `{"status":"ok"}`; зависимости не проверяются                                                                                                                                                                        |
| `GET /health/ready` | API :3000               | 200, если PostgreSQL отвечает и остановка не идёт; иначе 503. `checks.rabbitmq` — справочно (соединение публикации и топология): без брокера работают рейтинг и аутентификация, не проходит только публикация dev-tools (DEC-073) |
| `GET /health/ready` | Worker :3002            | 200, если PostgreSQL отвечает, RabbitMQ подключён, consumer подписан и остановка не идёт; иначе 503. Пауза из-за базы — `checks.database`                                                                                         |
| `GET /metrics`      | API :9464, Worker :9465 | Метрики Prometheus; во внутренней сети Docker Compose, на хост не публикуются                                                                                                                                                     |

## 9. Environment Variables

Конфигурация проверяется при старте (Joi): с некорректными значениями процесс не запускается —
пишет в stderr одну строку JSON (`"level":"fatal"`, в `errorMessage` — все неверные переменные) и
завершается с кодом 1; CLI-скрипты пишут строку `Error: …`. Локально значения читаются из `.env`
(`cp .env.example .env`), в тестах — из `.env.test`; переменные окружения имеют приоритет над
файлом.

### Общие для API и Worker

| Переменная                         | По умолчанию               | Описание                                                                                                                                                           |
| ---------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NODE_ENV`                         | `development`              | `development`, `production` или `test`                                                                                                                             |
| `SERVICE_NAME`                     | `tournament-betting`       | Поле `service` в логах                                                                                                                                             |
| `LOG_LEVEL`                        | `info`                     | `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent`                                                                                                       |
| `SHUTDOWN_TIMEOUT_MS`              | `15000`                    | Сколько ждать завершения начатой обработки при остановке, мс                                                                                                       |
| `DATABASE_URL`                     | — (обязательна)            | `postgresql://user:password@host:5432/db?schema=public`                                                                                                            |
| `DATABASE_POOL_MAX`                | `20`                       | Пул соединений обработки событий Worker (1–200)                                                                                                                    |
| `DATABASE_API_POOL_MAX`            | `10`                       | Пул HTTP-запросов и readiness (1–200)                                                                                                                              |
| `DATABASE_LOCK_TIMEOUT_MS`         | `5000`                     | `lock_timeout` соединений, мс; 0 — без ограничения                                                                                                                 |
| `DATABASE_STATEMENT_TIMEOUT_MS`    | `10000`                    | `statement_timeout` соединений, мс; 0 — без ограничения                                                                                                            |
| `DATABASE_TRANSACTION_MAX_RETRIES` | `3`                        | Повторы всей транзакции при deadlock и serialization failure (0–10)                                                                                                |
| `RABBITMQ_URL`                     | — (обязательна)            | `amqp://user:password@host:5672`, пользователь процесса ([раздел 7](#пользователи-и-права)); с хоста API и Worker читают один `.env` — в нём пользователь Worker-а |
| `RABBITMQ_PREFETCH`                | `1`                        | Только `1`: другое значение останавливает старт с ошибкой `"RABBITMQ_PREFETCH" must be 1: bet events are processed strictly one at a time` (DEC-049)               |
| `RABBITMQ_RETRY_DELAYS_MS`         | `5000,30000,120000`        | Задержки delayed retry через запятую, мс; их число — лимит повторов, сумма — окно ожидания пропущенной версии (раздел 16)                                          |
| `RABBITMQ_MANAGEMENT_URL`          | —                          | URL management API RabbitMQ (необязательна): конфигурация его принимает, приложение пока не вызывает; в Docker Compose процессам не передаётся                     |
| `CURRENCY_RATES_USD`               | — (обязательна)            | Курсы `CODE:RATE` через запятую, например `USD:1,EUR:1.08,THB:0.031,BTC:95000`; USD обязателен и равен 1                                                           |
| `CURRENCY_SCALES`                  | `USD:2,EUR:2,THB:2,BTC:8`  | Допустимое число знаков после точки в суммах по валютам; должно покрывать все валюты курсов                                                                        |
| `CURRENCY_RATES_EFFECTIVE_FROM`    | `2026-01-01T00:00:00.000Z` | Начало действия снимка `CURRENCY_RATES_USD` (ISO 8601 с `Z` или смещением); новый набор — позже последней версии и рассчитанных ставок (DEC-046, DEC-069)          |
| `CLI_LOG_LEVEL`                    | `warn`                     | Уровень логов CLI-скриптов; `LOG_LEVEL` на CLI не влияет                                                                                                           |

### API

| Переменная                            | По умолчанию                                  | Описание                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                | `3000`                                        | Порт HTTP API и health checks                                                                                                                                                                                                                                                                                                                |
| `METRICS_PORT`                        | `9464`                                        | Порт `GET /metrics` API                                                                                                                                                                                                                                                                                                                      |
| `SWAGGER_ENABLED`                     | `true`; при `NODE_ENV=production` — `false`   | Публиковать Swagger UI (`/api/docs`) и OpenAPI JSON (`/api/docs-json`)                                                                                                                                                                                                                                                                       |
| `JWT_SECRET`                          | — (обязательна для API, ≥ 32 символов)        | Секрет подписи HS256. В репозитории — только заглушка в `.env.example`; генерировать `openssl rand -base64 48`                                                                                                                                                                                                                               |
| `JWT_ALGORITHM`                       | `HS256`                                       | Единственный разрешённый алгоритм                                                                                                                                                                                                                                                                                                            |
| `JWT_ISSUER`                          | `tournament-betting`                          | Claim `iss`                                                                                                                                                                                                                                                                                                                                  |
| `JWT_AUDIENCE`                        | `tournament-betting-api`                      | Claim `aud`                                                                                                                                                                                                                                                                                                                                  |
| `JWT_ACCESS_TTL_SECONDS`              | `900`                                         | Срок access token, с (60–3600)                                                                                                                                                                                                                                                                                                               |
| `REFRESH_TOKEN_TTL_DAYS`              | `14`                                          | Срок refresh token и сессии, дни (1–90)                                                                                                                                                                                                                                                                                                      |
| `AUTH_COOKIE_NAME`                    | `refresh_token`                               | Имя cookie refresh token                                                                                                                                                                                                                                                                                                                     |
| `AUTH_COOKIE_SECURE`                  | `true`                                        | Атрибут `Secure`; `false` — только для локального HTTP (curl без TLS, тесты)                                                                                                                                                                                                                                                                 |
| `AUTH_COOKIE_SAME_SITE`               | `lax`                                         | Атрибут `SameSite`                                                                                                                                                                                                                                                                                                                           |
| `AUTH_RATE_LIMIT_TTL_SECONDS`         | `60`                                          | Окно rate limit `register`, `login`, `refresh`, с                                                                                                                                                                                                                                                                                            |
| `AUTH_RATE_LIMIT_MAX_ATTEMPTS`        | `10`                                          | Запросов за окно на клиента                                                                                                                                                                                                                                                                                                                  |
| `AUTH_LOGIN_MAX_FAILURES`             | `5`                                           | Неудачных входов подряд по паре email + IP клиента до временной блокировки входа с этого адреса (DEC-071)                                                                                                                                                                                                                                    |
| `AUTH_LOGIN_LOCKOUT_SECONDS`          | `900`                                         | Длительность временной блокировки входа, с                                                                                                                                                                                                                                                                                                   |
| `CORS_ORIGINS`                        | `http://localhost:5173,http://localhost:5174` | Разрешённые origins через запятую (раздел 21)                                                                                                                                                                                                                                                                                                |
| `HTTP_BODY_LIMIT`                     | `100kb`                                       | Максимальный размер тела запроса                                                                                                                                                                                                                                                                                                             |
| `TRUST_PROXY`                         | `false`                                       | Каким прокси доверять при определении IP клиента (`trust proxy` Express): `false`/`0`/пусто — никаким; число прокси 1–32; список IP, CIDR, `loopback`, `linklocal`, `uniquelocal` через запятую. `true` запрещено. От `req.ip` зависят лимиты, сессии и аудит: неверное значение даёт подмену IP или один счётчик на всех клиентов за прокси |
| `DEV_TOOLS_ENABLED`                   | `true`; при `NODE_ENV=production` — `false`   | Включить `/api/v1/dev-tools`                                                                                                                                                                                                                                                                                                                 |
| `DEV_TOOLS_BATCH_MAX`                 | `100`                                         | Максимум событий в `POST /api/v1/dev-tools/events/batch` (1–1000)                                                                                                                                                                                                                                                                            |
| `LEADERBOARD_REQUIRE_PLAYER_HEADER`   | `false`                                       | Требовать `X-Player-Id` (должен совпадать с `sub`)                                                                                                                                                                                                                                                                                           |
| `LEADERBOARD_PLAYER_HEADER_TEST_MODE` | `false`                                       | Тестовый режим исходного контракта: рейтинг по одному `X-Player-Id` без токена (DEC-076). При `NODE_ENV=production` — только `false`, иначе API не запускается                                                                                                                                                                               |

### Worker

| Переменная                          | По умолчанию | Описание                                           |
| ----------------------------------- | ------------ | -------------------------------------------------- |
| `WORKER_PORT`                       | `3002`       | Порт health checks Worker (внутренний)             |
| `WORKER_METRICS_PORT`               | `9465`       | Порт `GET /metrics` Worker (внутренний)            |
| `EVENT_DIAGNOSTICS_RETENTION_HOURS` | `72`         | Сколько хранить `event_diagnostics`, часы (1–8760) |

### Только Docker Compose

| Переменная                                             | По умолчанию                                     | Описание                                                                                                                                             |
| ------------------------------------------------------ | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BIND_ADDRESS`                                         | `127.0.0.1`                                      | Адрес хоста, на котором публикуются все порты (DEC-042)                                                                                              |
| `APP_PORT`                                             | `3000`                                           | Порт API на хосте                                                                                                                                    |
| `APP_STOP_GRACE_PERIOD`                                | `30s`                                            | Ожидание остановки `api` и `worker` до SIGKILL; больше `SHUTDOWN_TIMEOUT_MS`                                                                         |
| `API_NODE_ENV`                                         | `production`                                     | `NODE_ENV` сервиса `api`; `development` — для тестового режима рейтинга (`LEADERBOARD_PLAYER_HEADER_TEST_MODE=true`, DEC-076)                        |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`    | `tournament_betting`, `tournament`, `tournament` | База и владелец схемы: применяет миграции (сервис `migrate`)                                                                                         |
| `API_DATABASE_USER`, `API_DATABASE_PASSWORD`           | `tournament_api`, `tournament_api`               | Пользователь API, член роли `tournament_api_access` (DEC-061)                                                                                        |
| `WORKER_DATABASE_USER`, `WORKER_DATABASE_PASSWORD`     | `tournament_worker`, `tournament_worker`         | Пользователь Worker, член роли `tournament_worker_access` (DEC-061)                                                                                  |
| `POSTGRES_PORT`                                        | `5432`                                           | Порт PostgreSQL на хосте                                                                                                                             |
| `POSTGRES_EXPORTER_PASSWORD`                           | `exporter`                                       | Пароль роли `postgres_exporter` (только чтение статистики)                                                                                           |
| `RABBITMQ_DEFAULT_USER`, `RABBITMQ_DEFAULT_PASS`       | `tournament`, —                                  | Администратор брокера: management UI и `rabbitmq-users`, приложение им не входит. Создаётся только при первом запуске с пустым томом `rabbitmq_data` |
| `RABBITMQ_API_USER`, `RABBITMQ_API_PASSWORD`           | `tournament_api`, —                              | Пользователь RabbitMQ процесса `api` ([раздел 7](#пользователи-и-права))                                                                             |
| `RABBITMQ_WORKER_USER`, `RABBITMQ_WORKER_PASSWORD`     | `tournament_worker`, —                           | Пользователь RabbitMQ процесса `worker`                                                                                                              |
| `RABBITMQ_CLI_USER`, `RABBITMQ_CLI_PASSWORD`           | `tournament_cli`, —                              | Пользователь RabbitMQ сервиса `cli`                                                                                                                  |
| `RABBITMQ_PORT`, `RABBITMQ_MANAGEMENT_PORT`            | `5672`, `15672`                                  | AMQP и management UI на хосте                                                                                                                        |
| `PROMETHEUS_PORT`, `ALERTMANAGER_PORT`, `GRAFANA_PORT` | `9090`, `9093`, `3001`                           | Порты мониторинга на хосте                                                                                                                           |
| `GRAFANA_ADMIN_USER`, `GRAFANA_ADMIN_PASSWORD`         | `admin`, `admin`                                 | Вход в Grafana                                                                                                                                       |
| `ALERT_WEBHOOK_URL`                                    | `http://alert-receiver:8080/alerts`              | Куда Alertmanager отправляет уведомления                                                                                                             |
| `ALERT_HEARTBEAT_URL`                                  | `http://alert-receiver:8080/heartbeat`           | Куда отправляется сердцебиение `Watchdog` (dead man's switch)                                                                                        |
| `ALERT_HEARTBEAT_TIMEOUT_SECONDS`                      | `300`                                            | Через сколько секунд без сердцебиения `alert-receiver` пишет тревогу                                                                                 |

В `.env.example` эти переменные — в блоке «Только для docker-compose». В контейнерах строки
подключения собираются из них: `api` входит в PostgreSQL как `API_DATABASE_USER` и в RabbitMQ как
`RABBITMQ_API_USER`, `worker` — как `WORKER_DATABASE_USER` и `RABBITMQ_WORKER_USER`, `cli` — как
`API_DATABASE_USER` и `RABBITMQ_CLI_USER`. Общего `RABBITMQ_URL` у контейнеров нет,
`RABBITMQ_MANAGEMENT_URL` им не передаётся. `SERVICE_NAME` у процессов свой
(`tournament-betting-api`, `tournament-betting-worker`, `tournament-betting-cli`);
`NODE_ENV=production`, `SWAGGER_ENABLED` и `DEV_TOOLS_ENABLED` по умолчанию включены явно, чтобы
работали адреса и примеры README. Остальные параметры (курсы, retry, auth, CORS) берутся из
`.env`. У `JWT_SECRET` и паролей RabbitMQ в Compose значений по умолчанию нет: без `JWT_SECRET`
не запускается `api`, без паролей RabbitMQ — `rabbitmq-users`, а за ним `api`, `worker` и `cli`.
Пароль пользователя процесса — не короче 12 символов из `[A-Za-z0-9._~-]`, например
`openssl rand -hex 24`; пароли `.env.example` (`dev_api_password`, `dev_worker_password`,
`dev_cli_password`, у администратора `tournament`) — только для локальной разработки.
Значения по умолчанию годятся только для локального окружения: порты опубликованы на 127.0.0.1,
реальные секреты в репозиторий не попадают (`.env` в `.gitignore`). Чтобы открыть сервисы в сеть
(`BIND_ADDRESS=0.0.0.0`), сначала смените все пароли и `JWT_SECRET` и выключите
`DEV_TOOLS_ENABLED`.

## 10. Local Development

Требования: Node.js 22.12+ (линия 22), pnpm 10.28+ (`corepack enable`), Docker с Docker Compose
v2.

### Вариант 1: инфраструктура в Docker, API и Worker локально

```bash
pnpm install                                   # зависимости; postinstall — prisma generate
cp .env.example .env                           # затем задать JWT_SECRET (Быстрый старт)
docker compose up -d --wait postgres rabbitmq rabbitmq-users
pnpm db:migrate                                # миграции владельцем схемы из DATABASE_URL
pnpm dev                                       # API и Worker в watch-режиме (concurrently)
```

`pnpm dev` запускает два процесса с префиксами `API` и `WORKER`; по отдельности —
`pnpm dev:api` и `pnpm dev:worker`. Нужен корневой `.env`: оба процесса читают его
(`nest start --env-file ../../.env`). Локально они подключаются владельцем схемы из
`DATABASE_URL`; раздельные роли действуют в Docker Compose. К RabbitMQ оба процесса подключаются
пользователем Worker-а из `RABBITMQ_URL`; пользователей процессов создаёт сервис `rabbitmq-users`
([раздел 7](#пользователи-и-права)).

### Вариант 2: всё в Docker Compose

```bash
cp .env.example .env      # JWT_SECRET задать так же
docker compose up --build -d --wait
```

Поднимаются PostgreSQL, RabbitMQ, однократные `migrate`, `db-users` и `rabbitmq-users`, `api`,
`worker`, postgres_exporter, Prometheus, Alertmanager, `alert-receiver` и Grafana. Все порты
опубликованы только на `BIND_ADDRESS` (127.0.0.1).

| Сервис           | Образ                                                           | Что делает                                                                                                                                                                                                                                                                                                           |
| ---------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `migrate`        | `tournament-betting-migrator:local` (стадия `migrator`)         | `prisma migrate deploy` владельцем схемы (`POSTGRES_USER`), один раз                                                                                                                                                                                                                                                 |
| `db-users`       | `postgres:18.7-alpine3.25`                                      | После `migrate`, при каждом `up`: пользователи `tournament_api` и `tournament_worker` (пароли из `.env`) с членством в ролях `tournament_api_access` и `tournament_worker_access`, роль `postgres_exporter`. Падает, если пользователи API и Worker совпадают; у пользователя до v1.4 `tournament_app` снимает LOGIN |
| `rabbitmq-users` | `node:22.24.0-alpine3.25`                                       | Когда RabbitMQ здоров, при каждом `up`: пользователи `tournament_api`, `tournament_worker`, `tournament_cli` и их права из `infrastructure/rabbitmq/permissions.json` через management API, пароли из `.env` ([раздел 7](#пользователи-и-права))                                                                     |
| `api`            | `tournament-betting:local` (стадия `runtime`, CMD по умолчанию) | HTTP 3000 на `BIND_ADDRESS:APP_PORT`; `/metrics` 9464 — только во внутренней сети                                                                                                                                                                                                                                    |
| `worker`         | тот же образ, `node apps/worker/dist/apps/worker/src/main.js`   | Наружу не публикуется: health 3002 читает Docker, `/metrics` 9465 — Prometheus                                                                                                                                                                                                                                       |
| `cli`            | тот же образ, `node apps/api/dist/scripts/redrive-dlq.js`       | Профиль `cli`, с `up` не запускается: `docker compose run --rm cli …`. PostgreSQL — пользователь API, RabbitMQ — пользователь CLI                                                                                                                                                                                    |

`api` и `worker` стартуют, когда PostgreSQL и RabbitMQ здоровы, а `migrate`, `db-users` и
`rabbitmq-users` завершились успешно; их healthcheck — `/health/ready`.

Образ `runtime` — скомпилированный код API, Worker и CLI-скриптов и только те production-пакеты,
которые достижимы из зависимостей `apps/api` и `apps/worker`
(`infrastructure/docker/prune-runtime-modules.mjs`): без Prisma CLI, Prisma Studio, TypeScript и
`node_modules/.bin`. `node_modules` образа — 156 MB вместо 386 MB. Размер всего образа зависит от
хранилища Docker: с хранилищем containerd (по умолчанию в Docker Desktop) `docker image ls`
показывает 447 MB вместо 744 MB, CI (GitHub Actions) печатает 301 MB (DEC-075). Prisma CLI есть
только в `migrator`. CLI-скрипты — в том же образе:

- с RabbitMQ (`redrive-dlq`, `publish-settled`, `publish-rollback`, `seed`) — сервис `cli`:
  `docker compose run --rm cli apps/api/dist/scripts/<имя>.js [опции]`
  ([раздел 13](#13-publishing-test-events)). Опции идут после пути скрипта: команда сервиса
  заменяется целиком. Без аргументов `docker compose run --rm cli` — dry-run `dlq:redrive`. Если
  стек уже поднят, добавьте `--no-deps`: иначе `run` заново выполнит одноразовые `migrate`,
  `db-users` и `rabbitmq-users` (безвредно, но медленнее);
- только с PostgreSQL — `docker compose exec` в контейнере с нужной ролью БД: `create-admin` —
  в `api` ([администратор](#администратор)), `reconcile` — в `worker`
  ([раздел 11](#сверка-журнала-и-рейтинга)).

Если раньше запускался вариант 2, перед вариантом 1 остановите контейнеры приложения:
`docker compose stop api worker`.

**`.env` до отдельных пользователей RabbitMQ.** Добавьте в него из `.env.example` шесть строк
`RABBITMQ_API_USER`, `RABBITMQ_API_PASSWORD`, `RABBITMQ_WORKER_USER`, `RABBITMQ_WORKER_PASSWORD`,
`RABBITMQ_CLI_USER`, `RABBITMQ_CLI_PASSWORD` (вне локальной машины — свои пароли). Без них
`rabbitmq-users` завершается с ошибкой `RABBITMQ_API_PASSWORD is not set`, и `api` и `worker` не
запускаются. Том брокера пересоздавать не нужно; `RABBITMQ_DEFAULT_PASS` должен совпадать с
паролем, с которым том создан (прежнее значение по умолчанию — `tournament`, теперь его нет). Для
варианта 1 замените и `RABBITMQ_URL` строкой из `.env.example` (пользователь Worker-а): со старой
строкой процессы с хоста входят администратором.

### Адреса

| Сервис              | Адрес                                                                 | Учётные данные                                                       |
| ------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------- |
| API                 | http://localhost:3000/api/v1                                          | регистрация или `pnpm create-admin`                                  |
| Swagger             | http://localhost:3000/api/docs                                        | кнопка Authorize — access token                                      |
| Health API          | http://localhost:3000/health/live, http://localhost:3000/health/ready | —                                                                    |
| Health Worker       | http://localhost:3002/health/ready (только вариант 1)                 | —                                                                    |
| PostgreSQL          | `localhost:5432`, база `tournament_betting`                           | `tournament` / `tournament` — владелец схемы                         |
| RabbitMQ AMQP       | `localhost:5672`                                                      | пользователи процессов из `.env` ([раздел 7](#пользователи-и-права)) |
| RabbitMQ management | http://localhost:15672                                                | администратор `tournament` / `tournament` (`.env.example`)           |
| Grafana             | http://localhost:3001 (вариант 2)                                     | `admin` / `admin`                                                    |
| Prometheus          | http://localhost:9090 (вариант 2)                                     | —                                                                    |
| Alertmanager        | http://localhost:9093 (вариант 2)                                     | —                                                                    |
| Уведомления алертов | `docker compose logs -f alert-receiver`                               | —                                                                    |

### Администратор

Публичная регистрация создаёт только `PLAYER`; администратора создаёт CLI (DEC-054). Пароль
(12–128 символов) не передаётся аргументом — он виден в `ps` и истории shell: берётся из
`ADMIN_PASSWORD`, иначе из stdin, в TTY — запрос без эха.

```bash
pnpm create-admin --email admin@example.com          # спросит пароль
docker compose exec -e ADMIN_PASSWORD api node apps/api/dist/scripts/create-admin.js \
  --email admin@example.com                          # Docker Compose: ADMIN_PASSWORD из shell
```

Команда печатает `{"id","email","role"}` без пароля и хеша и пишет `admin_audit_log` с actor
`cli`; занятый email — ошибка `Email is already registered`. Администратор входит обычным
`POST /api/v1/auth/login` и строки рейтинга не имеет.

### Полезные команды

```bash
pnpm build             # сборка обоих приложений: apps/api/dist, apps/worker/dist
pnpm start:api         # запуск собранного API: node apps/api/dist/apps/api/src/main.js
pnpm start:worker      # запуск собранного Worker: node apps/worker/dist/apps/worker/src/main.js
pnpm lint              # ESLint
pnpm format:check      # Prettier (pnpm format — исправить)
pnpm typecheck         # tsc --noEmit
```

Аргументы скриптам передаются сразу после имени, без `--`: `pnpm reconcile --rebuild …`,
`pnpm db:restore <файл>`. pnpm 10 передаёт `--` в скрипт буквально; TypeScript-скрипты
(`parseCliArgs`) ведущий `--` отбрасывают, поэтому `pnpm seed -- --players 5` тоже работает.

Остановка: `docker compose down`; вместе с данными (volumes): `docker compose down -v`.

## 11. Database Migrations

- Схема описана в `prisma/schema.prisma`; CHECK-ограничения, права ролей и проверки данных,
  которые Prisma не описывает, дописаны SQL-кодом в файлы миграций.
- Миграции лежат в `prisma/migrations` (путь задан в `prisma.config.ts`).
- Prisma Client генерируется в `apps/api/src/infrastructure/database/generated` (в Git не
  хранится): автоматически после `pnpm install` или командой `pnpm prisma:generate`.

| Задача                                        | Команда                                                             |
| --------------------------------------------- | ------------------------------------------------------------------- |
| Применить миграции (локально, CI, production) | `pnpm db:migrate`                                                   |
| Применить миграции в Docker Compose           | `docker compose up migrate` (выполняется и при `docker compose up`) |
| Создать миграцию после изменения схемы        | `pnpm db:migrate:dev --name <name>`                                 |
| Проверить схему Prisma                        | `pnpm db:validate`                                                  |
| Проверить, что миграции совпадают со схемой   | `pnpm db:diff` (код выхода 2 — есть расхождения)                    |
| Посмотреть состояние                          | `pnpm exec prisma migrate status`                                   |

`prisma.config.ts` берёт `DATABASE_URL` из окружения, а если его нет — из `.env`. После создания
миграции проверьте SQL-файл: CHECK-ограничения и права, которых нет в схеме Prisma, добавляются
вручную. Применённые миграции не редактируются.

Миграции применяет владелец схемы, API и Worker работают под ролями `tournament_api_access` и
`tournament_worker_access` ([раздел 6](#роли-postgresql), DEC-061). Новая таблица или новый вид
запроса к таблице получает `GRANT` нужной роли в той же миграции, иначе процесс получит
`permission denied`. Пользователей окружения Docker Compose создаёт и обновляет одноразовый
сервис `db-users` при каждом `docker compose up`.

**Переход на v1.4.** Миграция `20261210170000_v1_4_users_rates_ordering` требует пустых таблиц
`bets`, `player_scores`, `score_ledger`, `processed_events`: старые ставки ссылаются на игроков,
которых нет в `users` (DEC-063). Файл миграции не меняется: она уже могла быть применена.

- Только локальное тестовое окружение: `docker compose down -v` (удаляет volumes со всеми
  данными) и миграции заново.
- База с ценными данными: сначала `pnpm db:backup`. Дальше нужна отдельная data migration:
  сопоставить старые `playerId` с учётными записями `users`, перевести `winAmount` из gross в net,
  заполнить новые `NOT NULL`-поля. В проекте её нет (раздел 16).

### Сверка журнала и рейтинга

`player_scores` — проекция `score_ledger`. Сверка (DEC-062):

```bash
pnpm reconcile        # dry-run: JSON-отчёт в stdout, данные не меняются; код выхода 2 — расхождения
```

Отчёт проверяет журнал против `player_scores` и ставок, а также курсы ставок: `rateIssues` —
рассчитанные ставки, у которых `rate_config_version` или `exchange_rate_usd` не совпадает со
снимком, действовавшим на их `settled_at` (DEC-069). Такое расхождение rebuild не исправляет:
очки ставки — бизнес-данные, нужен разбор и корректирующее событие.

Пересчёт проекции из журнала — только после dry-run и backup, с подтверждением, причиной,
исполнителем и ссылкой на backup:

```bash
pnpm reconcile --rebuild --confirm --reason "fix after incident #12" --actor ops@example.com \
  --backup backups/tournament_betting-20261210T120000Z.dump [--player <uuid> ...]
```

Rebuild берёт advisory lock, блокирует `player_scores` от параллельных начислений, пересчитывает
агрегат в одной транзакции, пишет `admin_audit_log` и повторяет сверку. Журнал не меняется. В
Docker Compose — в контейнере `worker` (у роли Worker есть `UPDATE player_scores`):
`docker compose exec -T worker node apps/api/dist/scripts/reconcile.js [опции]`.

### Backup и restore

Работают со стеком Docker Compose (сервис `postgres` запущен), решение — DEC-064:

```bash
pnpm db:backup                                   # → backups/tournament_betting-<UTC>.dump
BACKUP_DIR=/secure/place pnpm db:backup          # другой каталог
pnpm db:restore backups/tournament_betting-20261210T120000Z.dump [имя_базы]
```

- **Backup** (`scripts/backup.sh`): `pg_dump --format=custom --compress=6` в контейнере `postgres`
  от имени владельца схемы, пароль в командной строку не попадает. Файл с правами 600 принимается,
  только если его читает `pg_restore --list`. `GRANT` ролям процессов входят в дамп, сами роли —
  нет. Дамп содержит хеши паролей и сессии: храните его зашифрованным и с ограниченным доступом
  (`backups/` — в `.gitignore` и `.dockerignore`).
- **Restore drill** (`scripts/restore.sh`, §33.3) — только в новую базу, по умолчанию
  `tournament_betting_restore_<UTC>`; в существующую базу и в `POSTGRES_DB` скрипт не
  восстанавливает. Шаги: проверка файла → роли процессов (без LOGIN) → новая база →
  `pg_restore --single-transaction --exit-on-error` → health checks (все миграции применены,
  число строк `users`, `bets`, `score_ledger`, `processed_events`) → `reconcile` dry-run в
  одноразовом контейнере `worker` той же версии приложения. `SKIP_RECONCILE=1` пропускает сверку
  (например, если образ не собран). В конце скрипт печатает, как направить `DATABASE_URL`
  сервисов `api` и `worker` на копию и как удалить её.

Backup делается перед `pnpm reconcile --rebuild` (путь к файлу — в `--backup`) и перед
destructive-миграцией.

## 12. Running Tests

### Unit

Без внешней инфраструктуры:

```bash
pnpm test              # = pnpm test:unit
pnpm test:cov          # с отчётом покрытия в coverage/unit
```

Расчёт очков (net `winAmount`), конвертация и округление, scale валют, снимки курсов и версия
снимка, конфигурация, валидация событий обоих форматов и `schemaVersion`/`betVersion`, переходы
состояний и проверка версий ставки, политика ACK/retry/DLQ consumer'а, пауза consumer и проверка
зависимостей, отпечаток события, классификация ошибок БД, повтор транзакций, RabbitMQService на
заглушке amqp-connection-manager, права пользователей RabbitMQ и режим топологии каждого
процесса, возврат из DLQ, readiness обоих процессов, Producer, фильтр ошибок HTTP, метрики, очистка
секретов, отбор production-пакетов образа (`prune-runtime-modules.spec.ts`).

### Integration и E2E

Нужна отдельная тестовая инфраструктура: PostgreSQL на порту 55432 и RabbitMQ на порту 55672 с
данными в памяти (tmpfs), профиль `test` Docker Compose:

```bash
docker compose --profile test up -d --wait postgres-test rabbitmq-test
pnpm test:integration
pnpm test:e2e
pnpm test:all          # unit, integration и E2E подряд
```

Перед запуском тесты применяют миграции к тестовой базе и отказываются работать, если имя базы
или пользователь RabbitMQ не оканчиваются на `_test`: тесты очищают таблицы и очереди. Файлы
integration и E2E идут строго по одному (`maxWorkers: 1`; запуск с `--maxWorkers` больше 1
останавливается с ошибкой). Настройки — в `.env.test`: короткие задержки retry
(`RABBITMQ_RETRY_DELAYS_MS=300,600,900`), `AUTH_COOKIE_SECURE=false`, высокий лимит запросов
auth. Игроков тесты создают через `test/support/players.ts` (`createTestUser`,
`ensurePlayers`): событие с неизвестным игроком уходит в DLQ.

- **Integration** (реальный PostgreSQL): settlement и rollback, журнал, агрегат, повторная
  доставка, уникальность `eventId` и `betId`, повторно использованный `eventId`, проверка версий
  ставки, неизвестный игрок, снимки курсов (отказ версии задним числом, гонка регистрации и
  расчёта, валюта, убранная из конфигурации — `rate-snapshots.spec.ts`), параллельная обработка
  одной ставки и одного игрока, повтор транзакции при deadlock, `lock_timeout` и
  `statement_timeout`, атомарность при сбоях на промежуточных шагах, рейтинг с игроками без
  очков, сверка и rebuild, в том числе курсов ставок (`reconciliation.spec.ts`),
  права ролей БД, в том числе `INSERT` роли API в `player_scores` только колонки `player_id`
  (`database-privileges.spec.ts`), сессии и общие лимиты, блокировка входа по паре «email + IP»
  (`auth.spec.ts`, `rate-limits.spec.ts`). `rabbitmq-permissions.spec.ts` проверяет на реальном брокере каждое
  право и каждый отказ пользователей API, Worker и CLI: временных пользователей создаёт тот же
  `users.mjs` через management API на `localhost:55673` (другой адрес — `RABBITMQ_MANAGEMENT_API`).
- **E2E** (Producer → RabbitMQ → Worker → PostgreSQL → API): полный поток обоих событий в обоих
  форматах, delayed retry и DLQ по типам, нарушение порядка версий, задержанная доставка после
  смены курсов (`rate-change.e2e-spec.ts`), пачка из 300 пар settlement → rollback без единого
  повтора (`event-ordering.e2e-spec.ts`), регистрация, вход, refresh, вход с чужого сайта (`415`,
  `403`, без cookie) и блокировка входа по адресу (`auth.e2e-spec.ts`), лидерборд по JWT и в
  тестовом режиме, dev-tools, observability, отказ и восстановление PostgreSQL и RabbitMQ (API
  остаётся готов без брокера), graceful shutdown.

Остальные integration- и E2E-тесты подключаются к тестовому брокеру администратором
(`tournament_test` из `.env.test`).

Обязательные сценарии §12.4 — в `test/e2e/event-flow.e2e-spec.ts`,
`test/integration/settlement.spec.ts`, `test/integration/atomicity.spec.ts`,
`test/integration/concurrency.spec.ts`, `test/integration/leaderboard.spec.ts`,
`test/e2e/leaderboard-api.e2e-spec.ts`; тесты атомарности §21.11 —
`test/integration/atomicity.spec.ts`; проверки observability §22.11 —
`test/e2e/observability.e2e-spec.ts`.

Покрытие — отдельно для каждого набора: `pnpm test:cov` (`coverage/unit`),
`pnpm test:integration --coverage` и `pnpm test:e2e --coverage` (`coverage/integration`,
`coverage/e2e`).

### Конфигурация мониторинга

Нужен Docker (образы Prometheus и Alertmanager из `docker-compose.yml`):

```bash
pnpm check:monitoring       # promtool check config, amtool check-config
pnpm test:alerts            # unit-тесты правил алертов (promtool test rules)
pnpm test:alert-routing     # маршрутизация уведомлений (amtool config routes test)
pnpm test:alert-inhibition  # подавление уведомлений: отдельный Alertmanager с тем же конфигом
```

### Статические проверки

```bash
pnpm lint && pnpm format:check && pnpm typecheck && pnpm build && pnpm db:validate
```

### Аудит зависимостей

```bash
pnpm audit --prod --audit-level=moderate   # зависимости образа приложения
pnpm audit --audit-level=high              # всё дерево
```

Уязвимости в транзитивных зависимостях закрыты через `pnpm.overrides` в `package.json`: `effect`
3.22.6, `glob` 14.0.9, `minimatch` 11.0.12 для `test-exclude` (DEC-043).

### CI

`.github/workflows/ci.yml` (DEC-035):

| Задача            | Что проверяет                                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `quality`         | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test:cov`                                                                                                          |
| `migrations`      | `pnpm db:validate`; `prisma migrate diff --from-migrations prisma/migrations --to-schema prisma/schema.prisma --exit-code` на shadow database — при расхождении печатается недостающий SQL |
| `integration-e2e` | `pnpm test:integration`, `pnpm test:e2e` на service containers PostgreSQL и RabbitMQ с параметрами `.env.test`                                                                             |
| `security`        | gitleaks по всей истории git (`--redact`, правила `.github/gitleaks.toml`); `pnpm audit --prod --audit-level moderate` и `pnpm audit --audit-level high`                                   |
| `monitoring`      | `pnpm check:monitoring`, `test:alerts`, `test:alert-routing`, `test:alert-inhibition`                                                                                                      |
| `docker`          | Сборка образов `runtime` и `migrator`, наличие точек входа API и Worker в runtime-образе, отсутствие в нём `prisma`, `typescript` и `node_modules/.bin`, размер образа в логе (DEC-075)    |

pnpm ставится через corepack из Node по полю `packageManager` (`pnpm/action-setup` работал на
снятом с поддержки Node.js 20): `actions/setup-node` без кеша → `corepack enable && corepack
install` → `setup-node` с `cache: pnpm`. В `security` и `monitoring` зависимости не ставятся, кеш
pnpm выключен (`package-manager-cache: false`). Отчёт о покрытии — `actions/upload-artifact@v7`.
Все действия CI работают на Node.js 24: `actions/checkout@v5`, `actions/setup-node@v5`,
`actions/upload-artifact@v7` (v5 ещё на Node.js 20); gitleaks запускается образом Docker
`ghcr.io/gitleaks/gitleaks`, а не действием.

## 13. Publishing Test Events

Producer — `BetEventProducer` (`apps/api/src/modules/events/producers`). CLI-скрипты и dev-tools
API используют его: публикуют в `bet.events` с publisher confirm и `mandatory`. CLI печатает
опубликованные события в stdout в виде JSON; логи CLI идут в stderr, по умолчанию только `warn` и
выше (`CLI_LOG_LEVEL=info` — подробнее). Ошибка, включая неизвестную опцию, печатается одной
строкой `Error: …`, код выхода — 1.

`playerId` должен быть зарегистрированным игроком: событие с неизвестным игроком уходит в
`bet.settled.dlq` с `PLAYER_NOT_FOUND` (DEC-050). Поэтому `--player` у `publish:settled`
обязателен (кроме `--payload`); игрока создаёт регистрация ([раздел 14](#14-example-requests-and-responses))
или `pnpm seed`. Брокер не принял событие — код выхода 1.

С хоста (нужны `pnpm install` и `.env`):

```bash
pnpm publish:settled --player <playerId> --currency EUR --stake 50.00 --win 70.50
pnpm publish:rollback --bet <betId> --player <playerId>
```

В контейнере (вариант 2 раздела 10) — сервисом `cli` с пользователем RabbitMQ CLI. Опции идут
после пути скрипта; `--no-deps` не перезапускает одноразовые сервисы уже поднятого стека. Флаг `-T`
отключает псевдотерминал: без него Docker сливает stderr с stdout, и лог попал бы в JSON
результата.

```bash
docker compose run --rm --no-deps -T cli apps/api/dist/scripts/publish-settled.js --player <playerId> --currency EUR --win 70.50
docker compose run --rm --no-deps -T cli apps/api/dist/scripts/publish-rollback.js --bet <betId> --player <playerId>
```

Параметры `publish:settled`:

| Параметр                        | По умолчанию  | Описание                                                                                                    |
| ------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------- |
| `--player`                      | обязателен    | Игрок — id зарегистрированного `PLAYER`                                                                     |
| `--bet`, `--event-id`           | новые UUID    | Ставка и событие (при `--count` больше 1 — новые для каждой ставки)                                         |
| `--currency`                    | `USD`         | Валюта                                                                                                      |
| `--stake`                       | `50.00`       | Ставка                                                                                                      |
| `--win`                         | `70.50`       | Чистый выигрыш (net) — `winAmount`                                                                          |
| `--version`                     | `1`           | `betVersion`                                                                                                |
| `--schema-version`              | `1`           | `schemaVersion` (другое значение — проверка `UNSUPPORTED_SCHEMA_VERSION`)                                   |
| `--occurred-at`, `--settled-at` | текущее время | Временные метки; `--settled-at` выбирает снимок курсов                                                      |
| `--correlation-id`              | `eventId`     | AMQP `correlation_id`                                                                                       |
| `--count N`                     | `1`           | N разных ставок с теми же параметрами                                                                       |
| `--repeat N`                    | `1`           | Опубликовать одно и то же событие N раз (повторная доставка)                                                |
| `--format original`             | `extended`    | Исходный формат: payload без полей расширения, `eventId` — в `message_id`, `betVersion` — в `x-bet-version` |
| `--payload '<json>'`            | —             | Произвольный payload без проверки (для DLQ)                                                                 |

Параметры `publish:rollback`: `--bet` и `--player` (обязательны), `--event-id`, `--version` (по
умолчанию `2`), `--schema-version`, `--occurred-at`, `--correlation-id`, `--repeat`, `--format`,
`--payload`. С `--format original` скрипты печатают `{ messageId, betVersionHeader, payload }` —
то, что ушло в брокер.

Сценарии (`$PLAYER` — id зарегистрированного игрока):

```bash
# Повторная доставка: событие трижды, очки начислены один раз
pnpm publish:settled --player "$PLAYER" --win 10.00 --repeat 3

# Rollback раньше settlement: BET_NOT_FOUND, ждёт на delayed retry и применяется после settlement
BET=$(node -p 'crypto.randomUUID()')
pnpm publish:rollback --bet "$BET" --player "$PLAYER"
pnpm publish:settled --bet "$BET" --player "$PLAYER" --win 50.00

# Пропуск версии: rollback с betVersion 3 — BET_VERSION_GAP, после всех задержек — DLQ
BET=$(node -p 'crypto.randomUUID()')
pnpm publish:settled --bet "$BET" --player "$PLAYER" --win 5.00
pnpm publish:rollback --bet "$BET" --player "$PLAYER" --version 3

# Исходный формат задания
pnpm publish:settled --player "$PLAYER" --format original --currency EUR --win 70.50

# Тот же eventId с другим содержимым — EVENT_ID_CONFLICT, DLQ
EVENT=$(node -p 'crypto.randomUUID()')
pnpm publish:settled --player "$PLAYER" --event-id "$EVENT" --win 10.00
pnpm publish:settled --player "$PLAYER" --event-id "$EVENT" --win 999.00

# Неизвестный игрок, лишние знаки суммы, неизвестная валюта, некорректное событие — DLQ
pnpm publish:settled --player "$(node -p 'crypto.randomUUID()')" --win 10.00
pnpm publish:settled --player "$PLAYER" --currency USD --win 10.005
pnpm publish:settled --player "$PLAYER" --currency GBP
pnpm publish:settled --payload '{"eventType":"bet.settled","winAmount":-1}'
```

Сообщения DLQ видны в management UI: Queues → `bet.settled.dlq` или `bet.rollback.dlq` → Get
messages; в API — `GET /api/v1/dev-tools/events/:eventId`. Как вернуть их в обработку —
[раздел 15](#как-вернуть-события-из-dlq).

### Seed

```bash
# Демо-игроки (users и нулевая строка рейтинга), затем события полным путём
# Producer → RabbitMQ → Worker → PostgreSQL в порядке версий
pnpm seed --players 20 --bets-per-player 5 --rollbacks 3 [--password "<демо-пароль>"]

# Массовая вставка согласованных данных прямо в PostgreSQL (для EXPLAIN и нагрузки на рейтинг)
pnpm seed --mode database --players 100000
```

Режим `rabbitmq` (по умолчанию) печатает в отчёте id игроков и демо-пароль: под ними можно войти
и посмотреть рейтинг. В Docker Compose он запускается сервисом `cli`: игроков создаёт
пользователь PostgreSQL API, события публикует пользователь RabbitMQ CLI —
`docker compose run --rm --no-deps -T cli apps/api/dist/scripts/seed.js [опции]`. Режим `database`
пишет и пользователей, и ставки в обход обработчиков, поэтому работает только под владельцем
схемы (с хоста, `DATABASE_URL` из `.env`) и отказывается работать при `NODE_ENV=production`.

## 14. Example Requests and Responses

Примеры для локального запуска без TLS: чтобы curl отправлял refresh cookie по `http://`, в
`.env` задайте `AUTH_COOKIE_SECURE=false` (как в `.env.test`); браузер считает `localhost`
безопасным источником и этого не требует. Cookie хранится в файле `cookies.txt`.

### Регистрация

```bash
curl -i -c cookies.txt http://localhost:3000/api/v1/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"player@example.com","password":"correct-horse-battery-staple"}'
```

```http
HTTP/1.1 201 Created
X-Request-Id: 3b0f8a8e-3d0a-4c6b-9e8a-2f1d4a7b9c10
Set-Cookie: refresh_token=<opaque>; Path=/api/v1/auth; HttpOnly; SameSite=Lax; Expires=…
```

```json
{
  "user": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "email": "player@example.com",
    "role": "PLAYER"
  },
  "accessToken": "<access-jwt>",
  "expiresIn": 900
}
```

Refresh token в JSON не дублируется. Повторная регистрация того же email — `409
EMAIL_ALREADY_REGISTERED`.

### Вход, refresh, logout

```bash
curl -s -c cookies.txt http://localhost:3000/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"player@example.com","password":"correct-horse-battery-staple"}'

# rotation: новый access token и новый refresh cookie
curl -s -b cookies.txt -c cookies.txt -X POST http://localhost:3000/api/v1/auth/refresh \
  -H 'Origin: http://localhost:5173' -H 'X-CSRF-Protection: 1'

curl -s -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/v1/auth/me

curl -s -b cookies.txt -X POST http://localhost:3000/api/v1/auth/logout \
  -H 'Origin: http://localhost:5173' -H 'X-CSRF-Protection: 1'
```

Ответ `login` и `refresh` — как у регистрации. Неверный пароль или неизвестный email — одинаковые
`401 INVALID_CREDENTIALS` с сообщением `Invalid email or password`. Предъявление уже
использованного refresh token — `401 REFRESH_TOKEN_REUSED`, сессия отозвана.

Access token — JWT HS256 с claims:

```json
{
  "sub": "550e8400-e29b-41d4-a716-446655440000",
  "role": "PLAYER",
  "sid": "2b1e4c7a-9d3f-4e8b-a6c5-7f0d1e2a3b4c",
  "iss": "tournament-betting",
  "aud": "tournament-betting-api",
  "iat": 1781085600,
  "exp": 1781086500,
  "jti": "0f7c2d1e-5b8a-4c3e-9d6f-1a2b3c4d5e6f"
}
```

### Лидерборд

```bash
curl -s http://localhost:3000/api/v1/leaderboard -H "Authorization: Bearer $TOKEN"
```

```json
{
  "top": [
    { "rank": 1, "playerId": "550e8400-e29b-41d4-a716-446655440000", "score": "76.140000" },
    { "rank": 2, "playerId": "6f1d2c3b-4a59-4e8f-9a7b-1c2d3e4f5a6b", "score": "25.500000" },
    { "rank": 3, "playerId": "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d", "score": "0.000000" }
  ],
  "currentPlayer": {
    "playerId": "550e8400-e29b-41d4-a716-446655440000",
    "rank": 1,
    "score": "76.140000"
  }
}
```

Игрок без ставок — в рейтинге с `"0.000000"`. Для администратора `currentPlayer` — `null`.

Заголовок `X-Player-Id` чужого игрока:

```bash
curl -s http://localhost:3000/api/v1/leaderboard -H "Authorization: Bearer $TOKEN" \
  -H 'X-Player-Id: 6f1d2c3b-4a59-4e8f-9a7b-1c2d3e4f5a6b'
```

```json
{
  "statusCode": 403,
  "code": "PLAYER_ID_MISMATCH",
  "message": "X-Player-Id does not match the authenticated user",
  "details": [],
  "requestId": "f0c8b7c2-1a52-4bd8-9c2b-7d3e3b8a1c55"
}
```

Без токена — `401 AUTHENTICATION_REQUIRED`.

### Dev-tools (ADMIN)

Тело публикуется как есть, поэтому нужен полный payload ([раздел 5](#5-event-contracts)):

```bash
curl -s http://localhost:3000/api/v1/dev-tools/events/settled \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"eventId":"f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e","eventType":"bet.settled",
       "schemaVersion":1,"betVersion":1,"occurredAt":"2026-12-10T10:00:01.000Z",
       "betId":"8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01",
       "playerId":"550e8400-e29b-41d4-a716-446655440000","currency":"EUR",
       "stake":"50.00","winAmount":"70.50","settledAt":"2026-12-10T10:00:00.000Z"}'
```

Ответ — статус публикации, а не обработки; `correlationId` — `X-Request-Id` запроса, если это
UUID (без заголовка сервер генерирует UUID):

```json
{
  "routingKey": "bet.settled",
  "status": "PUBLISH_ACCEPTED",
  "eventId": "f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e",
  "correlationId": "3b0f8a8e-3d0a-4c6b-9e8a-2f1d4a7b9c10"
}
```

Путь события — `GET /api/v1/dev-tools/events/f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e`: этапы
`PUBLISH_ACCEPTED` → `PROCESSING_SUCCEEDED` (или `RETRY_SCHEDULED`, `DEAD_LETTERED` с кодом
ошибки), строка `processed_events` и запись журнала `CREDIT 76.140000`.

Блокировка пользователя:

```bash
curl -s -X POST http://localhost:3000/api/v1/admin/users/<userId>/block \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"reason":"suspected account sharing"}'
```

### Ошибка валидации

```bash
curl -s http://localhost:3000/api/v1/auth/register -H 'Content-Type: application/json' \
  -d '{"email":"player2@example.com","password":"short"}'
```

```json
{
  "statusCode": 400,
  "code": "VALIDATION_ERROR",
  "message": "Request validation failed",
  "details": [{ "field": "password", "reason": "MIN_LENGTH" }],
  "requestId": "a4d1c6e0-7b2f-4f0e-8d3a-9c5b1e2f3a4b"
}
```

Лишнее поле (например, `"role"`) — `reason` `UNKNOWN_FIELD`.

## 15. Error Handling

### Ошибки обработки событий

Каждая ошибка имеет стабильный код (`errorCode` в логе, `x-error-code` в DLQ, label `error_code`
в метриках) и категорию, которая определяет судьбу сообщения.

| Код                             | Категория         | Что происходит                                                                                                             |
| ------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------- |
| — (дубликат `eventId`)          | дубликат          | ACK без бизнес-эффекта, `bet_events_duplicate_total`                                                                       |
| `MALFORMED_MESSAGE`             | PERMANENT         | Тело не JSON-объект → DLQ                                                                                                  |
| `EVENT_TYPE_MISMATCH`           | PERMANENT         | `eventType` не совпадает с routing key → DLQ                                                                               |
| `UNSUPPORTED_SCHEMA_VERSION`    | PERMANENT         | `schemaVersion` не поддерживается → DLQ                                                                                    |
| `VALIDATION_FAILED`             | PERMANENT         | Нарушены формат или обязательность полей, нет `message_id` или `x-bet-version` в исходном формате, время из будущего → DLQ |
| `DECIMAL_SCALE_EXCEEDED`        | PERMANENT         | Знаков после точки больше scale валюты → DLQ                                                                               |
| `UNSUPPORTED_CURRENCY`          | PERMANENT         | Валюты нет в снимке курсов, действовавшем на `settledAt` → DLQ                                                             |
| `PLAYER_NOT_FOUND`              | PERMANENT         | `playerId` не зарегистрированный `PLAYER` → DLQ                                                                            |
| `RATE_SNAPSHOT_NOT_FOUND`       | PERMANENT         | На `settledAt` не действует ни один снимок курсов → DLQ                                                                    |
| `SCORE_OUT_OF_RANGE`            | PERMANENT         | Очки не помещаются в `NUMERIC(20,6)` → DLQ                                                                                 |
| `SCORE_INVARIANT_VIOLATION`     | PERMANENT         | Счёт игрока меньше списания → DLQ                                                                                          |
| `DATABASE_CONSTRAINT_VIOLATION` | PERMANENT         | Нарушено ограничение БД → DLQ                                                                                              |
| `EVENT_ID_CONFLICT`             | BUSINESS_CONFLICT | `eventId` уже зарегистрирован с другим типом или содержимым → DLQ                                                          |
| `STALE_BET_VERSION`             | BUSINESS_CONFLICT | `betVersion` меньше текущей версии ставки → DLQ                                                                            |
| `BET_VERSION_CONFLICT`          | BUSINESS_CONFLICT | Та же версия ставки у другого события → DLQ                                                                                |
| `INVALID_STATE_TRANSITION`      | BUSINESS_CONFLICT | Переход состояния недопустим → DLQ                                                                                         |
| `PLAYER_MISMATCH`               | BUSINESS_CONFLICT | `playerId` rollback не совпадает со ставкой → DLQ                                                                          |
| `BET_VERSION_GAP`               | RETRYABLE         | Предыдущая версия ставки ещё не применена → delayed retry, затем DLQ                                                       |
| `BET_NOT_FOUND`                 | RETRYABLE         | Rollback раньше settlement → delayed retry, затем DLQ                                                                      |
| `DATABASE_TIMEOUT`              | RETRYABLE         | Истёк `lock_timeout`, `statement_timeout` или время транзакции → delayed retry, затем DLQ (DEC-036)                        |
| `DATABASE_TRANSACTION_FAILED`   | RETRYABLE         | Deadlock или serialization failure после повторов транзакции → delayed retry, затем DLQ                                    |
| `UNEXPECTED_ERROR`              | RETRYABLE         | Неизвестная ошибка → delayed retry, затем DLQ                                                                              |
| `DATABASE_UNAVAILABLE`          | зависимость       | PostgreSQL недоступен: consumer на паузе, сообщение возвращается в очередь без расхода попытки (DEC-037)                   |

Любая ошибка откатывает транзакцию целиком: частичного начисления не бывает, `eventId` не
регистрируется, и повтор не считается дубликатом. Deadlock и serialization failure сначала
повторяются внутри процесса (`DATABASE_TRANSACTION_MAX_RETRIES` раз), и только потом сообщение
уходит на delayed retry. Недоступность PostgreSQL и сбой публикации копии попыток не тратят:
consumer на паузе (проверка через 1, 2, 4, затем каждые 5 с), в логе раз в минуту — `Consumers
are still paused`, в метриках — `app_consumers_paused{reason="database"|"publisher"}`.

### Как разобрать сообщение в DLQ

1. Алерт `DLQMessagesDetected` (метки `event_type`, `error_code`) сообщает о новых сообщениях в
   DLQ за 5 минут; `DLQNotEmpty` (info) — что DLQ не разобрана больше часа.
2. Заголовки сообщения: `x-error-code`, `x-error-category`, `x-retry-attempt`, `x-failed-at`,
   `x-original-routing-key`, `x-event-id` (management UI: Queues → `bet.settled.dlq` →
   Get messages).
3. Путь события — `GET /api/v1/dev-tools/events/:eventId` или лог Worker по `eventId`: поля
   `errorCode`, `reason` и детали (статус ставки и версии для конфликта).

### Как вернуть события из DLQ

После устранения причины (игрок зарегистрирован, settlement опубликован, добавлен курс) события
возвращаются в `bet.events` с исходным routing key (DEC-041, DEC-068). По умолчанию команда ничего
не меняет (dry-run). Возврат — только с `--confirm`, `--reason` и `--actor`: запись
`admin_audit_log` (`dlq.replay`: кто, почему, очереди, фильтры) делается до возврата первого
сообщения. DLQ читает только пользователь RabbitMQ CLI ([раздел 7](#пользователи-и-права)).

```bash
# в отдельном терминале: адрес пользователя CLI (в .env — пользователь Worker-а, DLQ он не читает)
export RABBITMQ_URL="amqp://tournament_cli:$(sed -n 's/^RABBITMQ_CLI_PASSWORD=//p' .env)@localhost:5672"
pnpm dlq:redrive                                 # dry-run: что было бы возвращено
pnpm dlq:redrive --error-code PLAYER_NOT_FOUND   # dry-run с фильтром
pnpm dlq:redrive --error-code PLAYER_NOT_FOUND --confirm \
  --reason "players registered, incident #12" --actor ops@example.com
```

В Docker Compose (стек поднят, поэтому `--no-deps`) — сервис `cli`: без аргументов он делает
dry-run, опции идут после пути скрипта.

```bash
docker compose run --rm --no-deps -T cli
docker compose run --rm --no-deps -T cli apps/api/dist/scripts/redrive-dlq.js --queue rollback \
  --limit 10 --confirm --reason "rates fixed, incident #12" --actor ops@example.com
```

| Параметр              | По умолчанию | Описание                                                               |
| --------------------- | ------------ | ---------------------------------------------------------------------- |
| `--confirm`           | —            | Вернуть события; без него — dry-run. Нужны `--reason` и `--actor`      |
| `--reason`, `--actor` | —            | Причина (до 500 символов) и исполнитель (до 320) для `admin_audit_log` |
| `--limit N`           | `100`        | Сколько событий вернуть (в dry-run — показать), не больше              |
| `--scan N`            | `10000`      | Сколько сообщений просмотреть в каждой DLQ, не больше                  |
| `--queue`             | обе          | `settled` или `rollback` — какая DLQ                                   |
| `--error-code`        | все          | Код ошибки: `x-error-code`, у старых копий — `x-last-error-code`       |
| `--event-id`          | все          | Одно событие: `x-event-id` или `message_id`                            |
| `--bet`               | все          | События одной ставки (`betId` из payload)                              |
| `--dry-run`           | —            | Явный dry-run; вместе с `--confirm` — ошибка                           |

Событие удаляется из DLQ только после того, как брокер подтвердил его копию. В копии сняты
заголовки отказа (`x-retry-attempt`, `x-error-code`, `x-failed-at` и другие), поэтому событие снова
получает все попытки; `x-redrive-count` увеличивается. Один запуск берёт из каждой DLQ не больше
сообщений, чем в ней было в начале: событие, которое после возврата снова не прошло обработку,
попадает в конец DLQ новой копией и ждёт следующего запуска. Сообщения, не подошедшие под фильтры,
до конца команды не подтверждаются: в этом запуске они не выдаются повторно и остаются в DLQ на
своих местах. Отчёт — JSON в stdout (`dryRun`, `scanned`, `redriven`, `wouldRedrive`, `skipped`,
`unknownType`, `items` без payload). Повторный запуск безопасен: уже применённое событие
распознаётся по `eventId` как дубликат.

### Ошибки HTTP

Все ошибки API имеют один формат (DEC-057):

```json
{
  "statusCode": 400,
  "code": "VALIDATION_ERROR",
  "message": "Request validation failed",
  "details": [{ "field": "email", "reason": "IS_EMAIL" }],
  "requestId": "f0c8b7c2-1a52-4bd8-9c2b-7d3e3b8a1c55"
}
```

| Статус | `code`                                                                                                                                                               | Когда                                                                                                                          |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 400    | `VALIDATION_ERROR`, `MALFORMED_JSON`                                                                                                                                 | DTO, заголовки, тело не JSON; `details` — поле и причина                                                                       |
| 401    | `AUTHENTICATION_REQUIRED`, `INVALID_ACCESS_TOKEN`, `ACCESS_TOKEN_EXPIRED`, `SESSION_REVOKED`, `INVALID_CREDENTIALS`, `INVALID_REFRESH_TOKEN`, `REFRESH_TOKEN_REUSED` | Нет или неверная аутентификация, сессия отозвана или истекла                                                                   |
| 403    | `FORBIDDEN`, `ACCOUNT_BLOCKED`, `ROLE_CHANGED`, `PLAYER_ID_MISMATCH`, `CSRF_REJECTED`                                                                                | Нет прав, пользователь заблокирован, роль изменилась (нужен refresh), identity mismatch, нет CSRF-заголовка или чужой `Origin` |
| 404    | `NOT_FOUND`, `USER_NOT_FOUND`, `EVENT_NOT_FOUND`                                                                                                                     | Неизвестный путь или ресурс                                                                                                    |
| 405    | `METHOD_NOT_ALLOWED`                                                                                                                                                 | Метод не поддерживается                                                                                                        |
| 409    | `CONFLICT`, `EMAIL_ALREADY_REGISTERED`                                                                                                                               | Конфликт состояния                                                                                                             |
| 413    | `PAYLOAD_TOO_LARGE`                                                                                                                                                  | Тело больше `HTTP_BODY_LIMIT`                                                                                                  |
| 415    | `UNSUPPORTED_MEDIA_TYPE`                                                                                                                                             | Тело не JSON (HTML-форма, `text/plain`), неподдерживаемая кодировка или charset тела                                           |
| 422    | `UNPROCESSABLE_ENTITY`                                                                                                                                               | Формат допустим, значение семантически неприемлемо                                                                             |
| 429    | `RATE_LIMITED`, `LOGIN_TEMPORARILY_LOCKED`                                                                                                                           | Rate limit или временная блокировка входа; заголовок `Retry-After`                                                             |
| 500    | `INTERNAL_ERROR`, `DATA_INTEGRITY_ERROR`                                                                                                                             | Внутренняя ошибка или нарушение инварианта данных; детали только в логе                                                        |
| 503    | `SERVICE_UNAVAILABLE`                                                                                                                                                | PostgreSQL недоступен (в том числе для проверки сессии) или запрос не уложился в таймаут базы                                  |

Stack trace, SQL, строки подключения и claims JWT в ответ не попадают. `requestId` совпадает с
заголовком `X-Request-Id` ответа и с полями `req.id` и `correlationId` в логе запроса.

### Алерты

Правила — `infrastructure/prometheus/alerts.yml`, тесты — `infrastructure/prometheus/alerts.test.yml`.
Пороги стартовые, демонстрационные. Доли и квантили считаются только при минимальном объёме за 5
минут: 20 наблюдений при порогах 5% и p95, 100 при 1% и p99. Устройство правил — DEC-030.

| Алерт                        | Severity           | Условие                                                                                |
| ---------------------------- | ------------------ | -------------------------------------------------------------------------------------- |
| `ApplicationDown`            | critical           | Prometheus не может собрать метрики API или Worker 1 мин                               |
| `PostgresDown`               | critical           | PostgreSQL недоступен (экспортер сообщает `pg_up = 0`) или недоступен приложению 1 мин |
| `PostgresExporterDown`       | warning            | postgres_exporter не отвечает 1 мин                                                    |
| `RabbitMQDown`               | critical           | RabbitMQ недоступен для Prometheus или для приложения 1 мин                            |
| `ConsumerUnavailable`        | critical           | Нет consumer на `bet.events.queue` (или очереди нет) 2 мин                             |
| `QueueBacklogHigh`           | warning / critical | Больше 1 000 / 10 000 ready-сообщений 5 мин                                            |
| `DLQMessagesDetected`        | warning            | В DLQ отправлены новые события за 5 мин; метки `event_type`, `error_code`              |
| `DLQNotEmpty`                | info               | В `bet.settled.dlq` или `bet.rollback.dlq` остаются сообщения больше часа              |
| `EventProcessingErrorsHigh`  | warning / critical | Больше 5% / 25% событий с ошибкой 5 мин (без ожидаемых повторов), не меньше 20 событий |
| `EventProcessingLatencyHigh` | warning            | p95 > 1 с (не меньше 20 событий) или p99 > 2.5 с (не меньше 100) 5 мин                 |
| `DatabaseDeadlocksDetected`  | warning            | Новые deadlocks за 5 мин                                                               |
| `DatabasePoolExhausted`      | critical           | Пул соединений заполнен и есть ожидающие запросы 1 мин                                 |
| `HighApiErrorRate`           | warning / critical | Больше 1% / 5% ответов 5xx 5 мин, не меньше 100 запросов                               |
| `HighApiLatency`             | warning            | p95 ответа API > 500 мс 5 мин, не меньше 20 запросов                                   |
| `DiskSpaceLow`               | warning / critical | Свободного места меньше 3× / 1.5× `disk_free_limit` RabbitMQ                           |

Мета-алерты о самом мониторинге: `Watchdog` (сердцебиение, всегда активен),
`MonitoringTargetDown`, `PrometheusRuleEvaluationFailures`, `PrometheusRuleEvaluationsMissed`,
`PrometheusNotificationsFailing`, `AlertmanagerNotificationsFailing`,
`MonitoringConfigReloadFailed`. Alertmanager группирует уведомления по `alertname`, `severity`,
`service` и подавляет вторичные алерты при отказе приложения, PostgreSQL или RabbitMQ. Подавление
учитывает `component`: недоступный Worker глушит только симптомы обработки событий
(`ConsumerUnavailable`, `QueueBacklogHigh`, `EventProcessing*`), недоступный API — только
`HighApiErrorRate` и `HighApiLatency`, `DatabasePoolExhausted` — только того же процесса.
Демонстрационный получатель пишет уведомления в лог (`docker compose logs -f alert-receiver`),
адрес — `ALERT_WEBHOOK_URL`. `Watchdog` раз в минуту идёт на `ALERT_HEARTBEAT_URL`; без
сердцебиения дольше `ALERT_HEARTBEAT_TIMEOUT_SECONDS` получатель пишет ошибку
`Alerting pipeline heartbeat lost` — так виден отказ самого Prometheus или Alertmanager.

## 16. Known Limitations

- **Последовательная обработка.** Один активный consumer и prefetch 1: пропускная способность
  ограничена одним событием в работе; длинная задержка одного события задерживает остальные.
  Путь масштабирования — партиции по `betId` (DEC-049).
- **Окно ожидания версии ограничено** (§9, §27.5). Событие с пропуском версии или rollback раньше
  settlement исчерпывает повторы (5 с, 30 с, 2 мин — около 2 мин 35 с) и уходит в DLQ; вернуть —
  `pnpm dlq:redrive --confirm` с `--error-code BET_VERSION_GAP` или `BET_NOT_FOUND`
  ([раздел 15](#как-вернуть-события-из-dlq)). Окно задаёт `RABBITMQ_RETRY_DELAYS_MS`: на каждую
  задержку создаётся своя TTL-очередь, например `5000,30000,120000,600000,1800000` даёт около
  42 мин. Для production план — хранилище ожидающих событий (parking): событие с пропущенной
  версией сохраняется и запускается автоматически после применения предыдущей версии. Не
  реализовано (DEC-047).
- **Нет data migration для данных до v1.4.** Миграция v1.4 требует пустых scoring-таблиц;
  перенос старых данных (`playerId` → `users`, `winAmount` из gross в net, новые `NOT NULL`-поля)
  не реализован (DEC-063).
- **Регистрация раньше событий.** Событие игрока, который ещё не зарегистрирован, уходит в DLQ
  (`PLAYER_NOT_FOUND`) и требует ручного возврата (DEC-050).
- **Проверка сессии на каждом запросе.** Мгновенный отзыв access token стоит одного запроса к
  PostgreSQL по первичным ключам на каждый аутентифицированный запрос; при недоступной БД
  защищённые маршруты отвечают `503` (DEC-065).
- **Параллельный refresh.** Два одновременных refresh с одним токеном считаются повторным
  использованием: отзываются family и сессия, нужен новый вход (DEC-053).
- **Общий rate limit в PostgreSQL** (DEC-066). Окно фиксированное: на стыке окон возможно до двух
  лимитов подряд. Флуд с одного IP сериализуется на одной строке счётчика. Лимиты считаются по
  `req.ip`: за обратным прокси нужен верный `TRUST_PROXY`, иначе возможна подмена IP или один
  счётчик на всех клиентов.
- **Блокировка входа — по адресу** (DEC-071). Неудачи считаются по паре «email + IP клиента»:
  перебор пароля одного email с многих адресов сдерживают только лимиты каждого адреса и
  стоимость Argon2id; общего порога на email нет — им можно было бы закрыть вход владельцу.
  Против распределённого перебора нужен внешний слой (WAF, CAPTCHA). Клиенты за одним NAT делят
  счётчик.
- **IAM без OAuth/SSO, 2FA, подтверждения email и восстановления пароля** (DEC-055).
- **Права RabbitMQ — по ресурсам, не по routing key** (DEC-067). Topic permissions не заданы: API
  и CLI могут публиковать в `bet.events` с любым routing key, тип события проверяет consumer.
  Чтение DLQ у CLI разрешает и consume, и purge: отдельного права только на `basic.get` в RabbitMQ
  нет. Integration- и E2E-тесты подключаются к тестовому брокеру администратором; права
  пользователей процессов проверяет `rabbitmq-permissions.spec.ts` на временных пользователях.
- **Backup вручную.** Расписание, retention, шифрование дампов и PITR не автоматизированы;
  сообщения RabbitMQ (в том числе DLQ) в backup не входят (DEC-064).
- **Стоимость запроса позиции.** Запрос позиции считает игроков выше текущего: для лидеров — по
  индексу (0.1–0.5 мс), для середины и конца рейтинга — Seq Scan, время растёт линейно: около
  20 мс на 100 000 игроков, 75–85 мс на 1 млн. Теперь в рейтинге все зарегистрированные игроки,
  включая нулевых, поэтому таблица растёт с регистрациями. Замеры и путь масштабирования — DEC-025.
- **Inbox растёт без ограничений.** `processed_events` хранит каждое событие, журнал ссылается на
  него (`ON DELETE RESTRICT`): очистка возможна только вместе с журналом (DEC-001).
- **Диагностика ограничена retention.** `event_diagnostics` хранится
  `EVENT_DIAGNOSTICS_RETENTION_HOURS`; старый путь события виден только по журналу и логам.
- **Курсы.** Новый снимок вступает в силу перезапуском Worker с новыми `CURRENCY_RATES_USD` и
  более поздним `CURRENCY_RATES_EFFECTIVE_FROM` ([раздел 4](#4-business-rules)). Задним числом
  курс не исправляется: снимок с моментом не позже последнего зарегистрированного или последней
  рассчитанной ставки не принимается, а уже рассчитанные ставки не пересчитываются.
- **Одно начисление и одно списание на ставку.** `UNIQUE (bet_id, type)` не допускает частичных
  корректировок и повторных расчётов (§27.2).
- **Ранг уникален.** Игроки с равными очками получают разные места (tie-break по UUID).
- **Фронтенды не реализованы** (DEC-059): сценарии проверяются через Swagger, curl и CLI.
- **Dev-tools без live logs, SSE и обзора очередей** (DEC-058).
- **Бизнес-метрики приблизительны.** Счётчики очков в Prometheus — float64; источник истины —
  `score_ledger`.
- **Observability.** Трассировка ограничена передачей W3C `traceparent` и `traceId` в логах;
  CPU и память контейнеров не собираются (DEC-030, DEC-031).
- **CI** (`.github/workflows/ci.yml`) рассчитан на репозиторий, корнем которого является этот
  проект; в подкаталоге файл переносится в корень, а подкаталог указывается в `PROJECT_DIR`
  (DEC-035).

## 17. Monorepo Workspace Structure

pnpm workspace (`pnpm-workspace.yaml`: `apps/*`, `packages/*`), все зависимости — в корневом
`node_modules` (`.npmrc`: `node-linker=hoisted`): Worker импортирует модули из `apps/api/src`,
Prisma Client и Jest ищут пакеты от корня (DEC-060).

```text
tournament-betting/
├── apps/
│   ├── api/                       # пакет api: весь backend-код и процесс API
│   │   ├── src/
│   │   │   ├── main.ts, app.module.ts
│   │   │   ├── config/            # configuration.ts, validation.schema.ts
│   │   │   ├── common/            # decorators, exceptions, filters, interceptors, pipes, utils
│   │   │   ├── infrastructure/    # database, rabbitmq, logger, metrics
│   │   │   ├── modules/           # auth, users, bets, scoring, leaderboard, events,
│   │   │   │                      # dev-tools, reconciliation
│   │   │   └── health/
│   │   ├── nest-cli.json, tsconfig.build.json, package.json
│   │   └── dist/                  # сборка: apps/api/src/main.js и scripts/*.js
│   └── worker/                    # пакет worker: процесс обработки событий
│       ├── src/                   # main.ts, worker.module.ts, bootstrap.util.ts
│       ├── nest-cli.json, tsconfig.build.json, package.json
│       └── dist/                  # сборка: apps/worker/src/main.js
├── prisma/
│   ├── schema.prisma
│   └── migrations/
├── scripts/                       # CLI: publish-settled, publish-rollback, redrive-dlq, seed,
│                                  # create-admin, reconcile
├── test/
│   ├── unit/                      # без внешней инфраструктуры
│   ├── integration/               # реальный PostgreSQL
│   ├── e2e/                       # Producer → RabbitMQ → Worker → PostgreSQL → API
│   └── support/                   # окружение, игроки, failpoints, TCP-прокси, чтение логов
├── infrastructure/
│   ├── docker/                    # backend.Dockerfile, postgres/db-users.sql, alert-receiver,
│   │                              # postgres-exporter
│   ├── rabbitmq/                  # rabbitmq.conf, enabled_plugins, permissions.json, users.mjs
│   ├── prometheus/, grafana/, alertmanager/
├── .github/workflows/ci.yml
├── docker-compose.yml, prisma.config.ts, tsconfig.json
├── package.json, pnpm-workspace.yaml, pnpm-lock.yaml, .npmrc
├── .env.example, .env.test
└── README.md, AGENTS.md, DECISIONS.md
```

Пакетов `apps/user-frontend`, `apps/developer-console` и `packages/*` нет: фронтенды не
реализованы (DEC-059), общего кода для них не требуется.

| Пакет         | Имя      | Команды                                                         |
| ------------- | -------- | --------------------------------------------------------------- |
| корень        | —        | `pnpm dev`, `build`, `lint`, `typecheck`, `test:*`, `db:*`, CLI |
| `apps/api`    | `api`    | `pnpm --filter api dev`, `build`, `start`                       |
| `apps/worker` | `worker` | `pnpm --filter worker dev`, `build`, `start`                    |

## 18. Starting API, Worker and both Frontends

| Что                 | Команда                                                        | Статус                  |
| ------------------- | -------------------------------------------------------------- | ----------------------- |
| Инфраструктура      | `docker compose up -d --wait postgres rabbitmq rabbitmq-users` | есть                    |
| API и Worker вместе | `pnpm dev`                                                     | есть                    |
| Только API          | `pnpm dev:api`                                                 | есть                    |
| Только Worker       | `pnpm dev:worker`                                              | есть                    |
| Всё в Docker        | `docker compose up --build -d --wait`                          | есть (раздел 10)        |
| User Frontend       | —                                                              | не реализован (DEC-059) |
| Developer Console   | —                                                              | не реализован (DEC-059) |

По §24.7 `pnpm dev` должен запускать и оба фронтенда; так как их нет, он запускает API и Worker.
Backend для фронтендов готов:

- регистрация, вход, refresh в cookie `HttpOnly` с CSRF-заголовком, logout, `GET /auth/me`;
- лидерборд по JWT в неизменном формате `{top, currentPlayer}`;
- CORS allowlist для `http://localhost:5173` и `http://localhost:5174` с credentials;
- dev-tools API для консоли: публикация событий через backend Producer, путь события, ставки,
  журнал игрока, пользователи, блокировка — только `ADMIN`, с аудитом;
- OpenAPI-описание всех endpoints (`/api/docs-json`) — основа для генерации клиента.

## 19. User Frontend walkthrough

User Frontend не реализован (DEC-059). Сценарии, которые он покрывал бы, проверяются через API
(Swagger UI: кнопка Authorize принимает access token):

| Экран §24.2         | Endpoint                                         | Проверка без UI                                                  |
| ------------------- | ------------------------------------------------ | ---------------------------------------------------------------- |
| Регистрация         | `POST /api/v1/auth/register`                     | curl из раздела 14: `201`, `role: PLAYER`, refresh cookie        |
| Вход и выход        | `POST /api/v1/auth/login`, `/refresh`, `/logout` | curl из раздела 14; rotation меняет cookie, старый токен → `401` |
| Профиль             | `GET /api/v1/auth/me`                            | `id`, `email`, `role`, `status`, `createdAt`                     |
| Лидерборд и позиция | `GET /api/v1/leaderboard`                        | новый игрок сразу в рейтинге с `0.000000`                        |
| Результат игры      | события публикуются Producer'ом внешней системы  | `pnpm publish:settled --player <id> …`, затем лидерборд          |

Браузерный клиент хранил бы access token только в памяти, refresh — в cookie `HttpOnly`;
запросы с cookie — с `credentials: 'include'` и заголовком `X-CSRF-Protection: 1` (раздел 21).

## 20. Developer Console walkthrough

Developer Console не реализована (DEC-059). Её сценарии — через dev-tools API под `ADMIN`
(раздел 8) или CLI:

| Экран §24.3           | Endpoint                                                            | CLI                                                |
| --------------------- | ------------------------------------------------------------------- | -------------------------------------------------- |
| Вход администратора   | `POST /api/v1/auth/login` учётной записью из `pnpm create-admin`    | `pnpm create-admin`                                |
| Event Simulator       | `POST /api/v1/dev-tools/events/settled`, `/rollback`, `/batch`      | `pnpm publish:settled`, `publish:rollback`, `seed` |
| Event Explorer        | `GET /api/v1/dev-tools/events`, `/events/:eventId`                  | лог Worker по `eventId`                            |
| Database Explorer     | `GET /api/v1/dev-tools/bets`, `/users`, `/players/:playerId/ledger` | `pnpm reconcile` (сверка)                          |
| Leaderboard Inspector | `GET /api/v1/leaderboard` под токеном игрока                        | —                                                  |
| DLQ                   | путь события в `/events/:eventId`                                   | `pnpm dlq:redrive` (dry-run), management UI        |
| System Health         | `GET /health/ready` API и Worker                                    | Grafana, Prometheus                                |
| Блокировка            | `POST /api/v1/admin/users/:id/block`, `/unblock`                    | —                                                  |

Сквозной сценарий: войти администратором → опубликовать settlement для зарегистрированного
игрока (`POST …/events/settled`) → `GET …/events/:eventId` показывает `PUBLISH_ACCEPTED` и
`PROCESSING_SUCCEEDED` → `GET …/players/:playerId/ledger` показывает `CREDIT` → лидерборд игрока
показывает очки. Live logs, SSE и обзор очередей не реализованы: их заменяют логи процессов,
management UI RabbitMQ и Grafana.

## 21. Ports, CORS and frontend environment variables

| Сервис            | Порт  | Публикация в Docker Compose                          |
| ----------------- | ----- | ---------------------------------------------------- |
| API (HTTP)        | 3000  | `127.0.0.1:3000`                                     |
| API `/metrics`    | 9464  | только внутренняя сеть                               |
| Worker health     | 3002  | только внутренняя сеть                               |
| Worker `/metrics` | 9465  | только внутренняя сеть                               |
| User Frontend     | 5173  | не реализован; порт зарезервирован в `CORS_ORIGINS`  |
| Developer Console | 5174  | не реализована; порт зарезервирован в `CORS_ORIGINS` |
| Grafana           | 3001  | `127.0.0.1:3001`                                     |
| Prometheus        | 9090  | `127.0.0.1:9090`                                     |
| Alertmanager      | 9093  | `127.0.0.1:9093`                                     |
| RabbitMQ AMQP     | 5672  | `127.0.0.1:5672`                                     |
| RabbitMQ UI       | 15672 | `127.0.0.1:15672`                                    |
| PostgreSQL        | 5432  | `127.0.0.1:5432`                                     |

**CORS.** API разрешает только origins из `CORS_ORIGINS` (по умолчанию
`http://localhost:5173,http://localhost:5174`), с `credentials`; `*` не используется. Новый
origin — добавить в `CORS_ORIGINS` и перезапустить API.

**Cookie и CSRF.** Refresh cookie: `HttpOnly`, `Secure` (`AUTH_COOKIE_SECURE`), `SameSite`
(`AUTH_COOKIE_SAME_SITE`, `lax`), `Path=/api/v1/auth`. `refresh` и `logout` обязаны передавать
`X-CSRF-Protection: 1`, а переданный `Origin` должен быть в `CORS_ORIGINS`: с таким заголовком
браузер не отправит запрос с чужого сайта без preflight, а preflight отклоняет CORS. `register`
и `login` cookie выставляют: чужой сайт не должен войти браузером под своей учётной записью
(login CSRF). Поэтому API принимает тело только как JSON — HTML-форма без preflight получает
`415` — и отклоняет `register` и `login` с чужим `Origin` (`403 CSRF_REJECTED`, DEC-072).

**Переменные будущих фронтендов.** Оба приложения Vite использовали бы один параметр:

| Переменная          | Значение для локального запуска | Описание                          |
| ------------------- | ------------------------------- | --------------------------------- |
| `VITE_API_BASE_URL` | `http://localhost:3000/api/v1`  | Базовый адрес API; один для обоих |

В переменные `VITE_*` попадает только публичная конфигурация: они встраиваются в JavaScript
браузера. Строки подключения к RabbitMQ и PostgreSQL, `JWT_SECRET` и другие секреты во фронтенд
не передаются; публикация событий из браузера идёт только через dev-tools API (DEC-058).
