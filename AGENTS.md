# AGENTS.md

Правила для разработчиков и AI coding agents, работающих с Tournament Betting Service
(техническая документация v1.4). Запуск, контракты и API — в [README.md](README.md); причины
решений — в [DECISIONS.md](DECISIONS.md). Меняя поведение, обновляйте оба документа и добавляйте
запись `DEC-NNN`, если решение спорное; отменённое решение не удаляется, а помечается
`Status: Superseded by DEC-NNN`.

## Архитектура

Модульный монолит NestJS в pnpm-монорепо: одна кодовая база, два процесса (DEC-060).
PostgreSQL — источник истины, RabbitMQ — только доставка событий.

- **API** (`apps/api`, точка входа `apps/api/src/main.ts`, `app.module.ts`): auth, users
  (администрирование), leaderboard, dev-tools, health. Публикует тестовые события через
  `BetEventProducer` (`events-publisher.module.ts`), событий не потребляет.
- **Worker** (`apps/worker`, `apps/worker/src/main.ts`, `worker.module.ts`): consumer, handlers,
  retry, DLQ, снимки курсов, retention диагностики (`events-consumer.module.ts`). Своих
  бизнес-модулей нет: всё импортируется из `apps/api/src`.
- Consumer (`apps/api/src/modules/events/consumers/bet-events.consumer.ts`) разбирает и
  проверяет сообщение и решает его судьбу (ACK, delayed retry, DLQ). Бизнес-правил в consumer
  нет. Событие принимается в расширенном формате и в исходном формате задания (DEC-048).
- Handler (`apps/api/src/modules/events/handlers`) открывает транзакцию, регистрирует `eventId`
  в inbox `processed_events` и вызывает `BetsService`.
- `BetsService` (`apps/api/src/modules/bets`) проверяет игрока, версию ставки и переход, меняет
  ставку, журнал `score_ledger` и агрегат `player_scores` через переданный transaction client.
  Правила переходов — `entities/bet-transitions.ts`.
- `ScoringService` (`apps/api/src/modules/scoring`) — единственное место расчёта и округления
  очков; курс берёт `CurrencyRateSnapshotService` по `settledAt` (DEC-046).
- `ConsumptionGuard` ставит consumer на паузу, пока недоступны PostgreSQL или публикация
  (DEC-037); `DeadLetterRedriveService` возвращает события из DLQ (`pnpm dlq:redrive`, DEC-041,
  DEC-068).
- `LeaderboardRepository` — SQL рейтинга, одна read-only транзакция `REPEATABLE READ` на ответ.
- `apps/api/src/infrastructure` — PostgreSQL (Prisma, пулы соединений, `TransactionRunner`),
  RabbitMQ, логи, метрики.
- Готовность API (`/health/ready`) зависит только от PostgreSQL и остановки: API сообщений не
  потребляет, RabbitMQ у него в отчёте справочно (DEC-073). Готовность Worker-а требует брокера.
- Пакет, который загружает код API, Worker-а или CLI-скриптов, объявляется в `dependencies`
  `apps/api` (или `apps/worker`): в runtime-образ попадают только пакеты, достижимые из этих
  зависимостей (`infrastructure/docker/prune-runtime-modules.mjs`, DEC-075).

Гарантия: at-least-once доставка, effectively-once бизнес-эффект для каждого `eventId`. Не
заявляйте exactly-once доставку. Фронтенды (§24) не реализованы (DEC-059): не создавайте
`apps/user-frontend` и `apps/developer-console` без отдельного решения.

## Структура каталогов

| Каталог                                                     | Что там                                                                                                                               |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/config`                                       | Загрузка и проверка конфигурации (Joi): `appConfig` (API), `workerAppConfig` (Worker), CLI                                            |
| `apps/api/src/common`                                       | Коды ошибок событий и API, исключения, фильтр ошибок HTTP, guards (JWT, роли, CSRF), декораторы, утилиты                              |
| `apps/api/src/infrastructure/database`                      | `PrismaService`, `TransactionRunner`, классификация ошибок БД, `generated/` (не редактировать)                                        |
| `apps/api/src/infrastructure/rabbitmq`                      | Подключение, топология, публикация, consumer, retry и DLQ                                                                             |
| `apps/api/src/infrastructure/logger`, `…/metrics`           | Pino, Prometheus                                                                                                                      |
| `apps/api/src/modules/<module>`                             | `auth`, `users`, `audit`, `bets`, `scoring`, `events`, `leaderboard`, `dev-tools`, `reconciliation`                                   |
| `apps/api/src/health`                                       | Liveness и readiness (профили `api` и `worker`)                                                                                       |
| `apps/worker/src`                                           | `main.ts`, `worker.module.ts`, `bootstrap.util.ts` — только процесс Worker                                                            |
| `prisma/schema.prisma`, `prisma/migrations`                 | Схема БД и миграции                                                                                                                   |
| `scripts/`                                                  | CLI: публикация событий, seed, возврат из DLQ, создание администратора, сверка; `backup.sh`, `restore.sh`                             |
| `test/unit`, `test/integration`, `test/e2e`, `test/support` | Тесты и их инфраструктура                                                                                                             |
| `infrastructure/`                                           | `docker` (Dockerfile, `postgres/db-users.sql`), `rabbitmq` (`permissions.json`, `users.mjs`), `prometheus`, `alertmanager`, `grafana` |
| `.github/`                                                  | CI (`workflows/ci.yml`), правила gitleaks                                                                                             |

## Naming conventions

- Файлы — kebab-case с ролью: `bets.service.ts`, `bets.repository.ts`,
  `bet-events.consumer.ts`, `bet-settled-event.dto.ts`, `bet-status.enum.ts`. Логический модуль
  не называется так же, как компонент, даже с другим регистром.
- Классы — PascalCase с ролью: `BetsService`, `BetEventsConsumer`, `BetSettledEventDto`.
- Таблицы и колонки — snake_case (`player_scores.total_score`); в Prisma-модели — camelCase с
  `@map`/`@@map`.
- Индексы — `idx_<table>_<purpose>`, уникальные — `uq_<table>_<columns>`, CHECK —
  `chk_<table>_<rule>`.
- События — `bet.<action>`; очередь событий — `bet.events.queue`; retry —
  `bet.retry.<задержка>.queue`; DLQ — `bet.<action>.dlq`.
- Коды ошибок событий — UPPER_SNAKE_CASE в `apps/api/src/common/exceptions/error-codes.ts`,
  коды ошибок API — в `ApiErrorCode` (`apps/api/src/common/filters/api-exception.ts`); новый код
  добавляется туда, а не строкой на месте.
- Метрики — snake_case с единицей и суффиксом типа (`_total`, `_seconds`). Labels — только с
  ограниченным набором значений; `playerId`, `betId`, `eventId`, `userId`, email в labels
  запрещены.
- Комментарии в коде и документация — на русском; идентификаторы, сообщения логов, тексты
  ошибок API и метрик — на английском.

## Правила TypeScript

- `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `useUnknownInCatchVariables`
  включены — не отключайте их.
- `any` запрещён (ESLint `no-explicit-any`); для внешних данных используйте `unknown` и
  проверку.
- Промисы не теряются (`no-floating-promises`): `await` или явный `void` с обработкой ошибки.
- Импорты типов — `import type` / `import { type … }`.
- Конфигурация читается только через `appConfig` (`@Inject(appConfig.KEY)`), не через
  `process.env` в бизнес-коде. Новая переменная — в `configuration.ts`,
  `validation.schema.ts`, `.env.example`, `.env.test` (если нужна тестам), Docker Compose и
  README (раздел 9).
- Внешние входные данные (сообщения, HTTP-запросы, заголовки) проверяются на границе: DTO
  class-validator с `whitelist` и `forbidNonWhitelisted`, pipes для параметров.

## Identity и доступ

- Пользователь API определяется только проверенным access token: `sub` = `users.id`
  (`JwtAuthGuard`, `@CurrentUser()`). `playerId` из body, query или заголовка не доказывает
  владение: `X-Player-Id` лидерборда лишь сверяется с `sub` (`PLAYER_ID_MISMATCH`, DEC-052).
  Исключение — явный тестовый режим `LEADERBOARD_PLAYER_HEADER_TEST_MODE` (запрещён при
  `NODE_ENV=production`) на маршрутах с `@PlayerHeaderTestMode()` (DEC-076); не ставьте эту
  метку на другие маршруты.
- Аутентификация глобальная: каждый маршрут, кроме `@Public()` и health, проходит `JwtAuthGuard`,
  который на каждом запросе сверяет сессию `sid`, статус и роль с БД (`AccessSessionVerifier`,
  DEC-065). Не кешируйте это состояние: отзыв должен действовать сразу.
- Права — `@Roles('ADMIN')` и `RolesGuard` на backend (роль, сверенная с БД); скрытие в UI не
  защита. Административное действие, которое что-то меняет, пишет `admin_audit_log` (actor,
  action, target, reason, requestId).
- Endpoint, который аутентифицирует refresh cookie, защищается `CsrfGuard`
  (`X-CSRF-Protection: 1`, `Origin` из `CORS_ORIGINS`). Анонимный endpoint, который выставляет
  cookie (`register`, `login`), — `TrustedOriginGuard`. Тело запроса — только JSON
  (`requireJsonBody` в `main.ts`): не подключайте парсеры форм — urlencoded, multipart, text
  (DEC-072).
- JWT подписывается и проверяется пакетом `jsonwebtoken` (`AccessTokenService`; `@nestjs/jwt`
  только ESM и не грузится в Jest) со строго заданным алгоритмом (`JWT_ALGORITHM`), `iss`, `aud`,
  `exp`; `sid` обязателен. В токен не кладутся пароль, refresh token и персональные данные.
  Refresh token в БД — только SHA-256.
- Rate limit и блокировка входа — общие счётчики в PostgreSQL (`PostgresThrottlerStorage`,
  `LoginAttemptsService`, DEC-066). Блокировка входа — по паре «email + IP клиента», не по
  одному email: иначе чужие неверные пароли закрывают вход владельцу (DEC-071). IP клиента —
  только `req.ip` по `TRUST_PROXY`; `X-Forwarded-For` сами не читайте.
- Регистрация создаёт `users`, строку `player_scores` с нулём и первую сессию в одной транзакции
  (DEC-045). Строку рейтинга API вставляет только по `player_id`: у его роли `INSERT` лишь на эту
  колонку, счёт и время — значения по умолчанию (DEC-074); `ADMIN` — только `pnpm create-admin`, без строки рейтинга. Worker не создаёт пользователей:
  неизвестный игрок — `PLAYER_NOT_FOUND` (DEC-050).
- Пароли, хеши, токены, cookie и заголовок `Authorization` не попадают в логи, ответы и тексты
  ошибок.

## Деньги и очки: запрет `number`

- Денежные суммы, курсы и очки — только decimal.js (`PreciseDecimal` из
  `apps/api/src/common/utils/decimal.util.ts`) и строки. `number`, `parseFloat`, `Math.round`
  для них запрещены (ESLint запрещает `parseFloat` и `Math.round`).
- `winAmount` — чистый выигрыш (net): `stake` из него не вычитается (DEC-044).
- Scale входной суммы — по валюте (`CURRENCY_SCALES`); лишние знаки — `DECIMAL_SCALE_EXCEEDED`,
  не округление (DEC-056).
- В PostgreSQL — `NUMERIC` (`stake`, `win_amount` — `(20,8)`, курс — `(20,10)`, очки —
  `(20,6)`). Значения в SQL передаются строками с `::numeric` и читаются как `::text`.
- Округление — только в `ScoringService` (`ROUND_HALF_UP`, 6 знаков). Не округляйте в
  репозиториях, SQL и конвертере.
- В JSON (события и API) денежные значения и очки — строки.
- Курс — только из снимка, действовавшего на `settledAt`, без fallback (DEC-046). Снимки не
  меняются; новый набор курсов — новая версия с `effective_from` позже последней версии и
  последней рассчитанной ставки: курс задним числом не меняется (DEC-069). Выбор курса идёт под
  разделяемой advisory-блокировкой до `COMMIT` — не выбирайте курс вне `findRate`.
- Поддержку валюты события решает тот же снимок на `settledAt`, а не текущая конфигурация
  Worker: не проверяйте валюту по `CURRENCY_RATES_USD` или `CURRENCY_SCALES` до транзакции
  (DEC-070).
- Единственное исключение — значения метрик Prometheus (float64): они не бизнес-данные.

## Prisma и SQL

- Схема — `prisma/schema.prisma`. Изменение схемы — только новой миграцией
  (`pnpm db:migrate:dev --name <name>`); применённые миграции не редактируются. После правки
  проверяйте `pnpm db:validate` и `pnpm db:diff`.
- CHECK-ограничения, права и проверки данных Prisma не описывает: добавляйте их SQL-кодом в
  файл миграции. Проверяйте сгенерированный SQL глазами: в нём не должно быть посторонних строк
  (например, вывода CLI).
- API и Worker работают под разными ролями (DEC-061): `tournament_api_access` и
  `tournament_worker_access`. Новая таблица или новый вид запроса получает `GRANT` нужной роли в
  той же миграции; журналу, inbox, снимкам курсов и аудиту — только `INSERT` (и `SELECT`, если
  нужен), никогда `UPDATE` и `DELETE`. DDL runtime-ролям не выдаётся. Сценарий добавляется в
  `test/integration/database-privileges.spec.ts`.
- `apps/api/src/infrastructure/database/generated` создаёт `prisma generate`; не редактируйте его
  и не добавляйте в Git.
- Запросы, от которых зависят идемпотентность и конкурентность (`ON CONFLICT … RETURNING`,
  `FOR UPDATE`, атомарные обновления счёта), пишутся через `$queryRaw`/`$executeRaw` с tagged
  template. Строки SQL не собираются конкатенацией.
- В `ORDER BY` и `WHERE` квалифицируйте колонки алиасом таблицы (`ps.total_score`): иначе
  PostgreSQL может взять одноимённый алиас из `SELECT` (DEC-025).
- Новые запросы рейтинга проверяйте через `EXPLAIN (ANALYZE, BUFFERS)` на объёме
  `pnpm seed --mode database`.

## Транзакции

- Изменение нескольких бизнес-таблиц (`processed_events`, `bets`, `score_ledger`,
  `player_scores`; при регистрации — `users`, `player_scores`, `auth_sessions`,
  `refresh_tokens`) — только в одной транзакции через `TransactionRunner.run` и один transaction
  client, переданный во все репозитории. Не используйте `this.prisma` внутри бизнес-операции.
- Регистрация `eventId` в `processed_events` — часть той же транзакции. Никогда не фиксируйте её
  отдельной транзакцией и не пишите inbox при отказе, retry или DLQ.
- Порядок блокировок одинаков везде: `processed_events` → строка ставки (`SELECT … FOR UPDATE`) →
  строка счёта игрока. Новая операция должна соблюдать его.
- Версия ставки проверяется под блокировкой строки: применяется только `betVersion = current + 1`
  (DEC-047). Не ослабляйте проверку до «больше текущей».
- Счёт игрока меняется только атомарным SQL: для `CREDIT` — `total_score = total_score + amount`
  с проверкой границы `NUMERIC(20,6)`, для `DEBIT` — `UPDATE … WHERE total_score >= amount
RETURNING`. Никаких «прочитать — посчитать в Node.js — записать».
- `score_ledger` только дополняется: `UPDATE` и `DELETE` журнала запрещены. Отмена — новая запись
  `DEBIT`. Исправление агрегата — только `pnpm reconcile --rebuild` из журнала (DEC-062).
- Уровень изоляции бизнес-транзакций — READ COMMITTED; SERIALIZABLE не включается без
  обоснования в DECISIONS.md. Deadlock и serialization failure повторяет `TransactionRunner`
  целиком — не повторяйте отдельные запросы.
- Нарушение инварианта — исключение, которое откатывает всю транзакцию. Не «чините» данные
  молча.
- Пул `api` (`prisma.api`, `TransactionRunner.readSnapshot`) — только чтение для HTTP и
  readiness; транзакции обработки событий идут через основной пул Worker (DEC-036).
- У каждого соединения есть `lock_timeout` и `statement_timeout`; сработавший таймаут —
  `DATABASE_TIMEOUT`, временная ошибка. Новый SQLSTATE или код Prisma классифицируется в
  `database-errors.ts` и покрывается тестом.

## Идемпотентность

- У каждого события есть `eventId`; повторное событие не должно давать второго бизнес-эффекта.
- Защита — ограничения БД (`processed_events.event_id`, `score_ledger.event_id`,
  `score_ledger (bet_id, type)`, `bets.bet_id`), а не проверки в TypeScript. Не заменяйте их
  проверкой «существует ли запись».
- `betId` не является идентификатором события. В исходном формате идентификатор события —
  свойство AMQP `messageId`, версия ставки — заголовок `x-bet-version` (DEC-048).
- `schemaVersion` — версия формата, `betVersion` — порядок событий ставки; не смешивайте их.
  Новая версия формата требует обработчика до выпуска Producer'а.
- Inbox хранит отпечаток содержимого (`payload_hash`, `event-fingerprint.ts`): повтор `eventId` с
  другим содержимым — `EVENT_ID_CONFLICT`, а не дубликат. Новое бизнес-поле события добавляется в
  отпечаток. Время публикации (`occurredAt`) в отпечаток не входит.
- UUID из внешних данных приводятся к нижнему регистру на границе: код сравнивает
  идентификаторы как строки.
- Rollback списывает сохранённое `bets.score_awarded`, а не пересчитывает очки по курсу.
- Новый тип события получает свой `eventType` и routing key, привязку к `bet.events.queue`,
  DLQ, регистрацию в inbox и тест на повторную доставку.

## ACK/NACK

- Manual ACK. ACK — только после успешного COMMIT или для дубликата.
- Ошибка до COMMIT — никогда не ACK как успех. Судьба сообщения определяется категорией ошибки
  (`EventProcessingError.category`: `retryable`, `permanent`, `conflict`; в заголовке DLQ —
  `RETRYABLE`, `PERMANENT`, `BUSINESS_CONFLICT`):
  - `RETRYABLE` (`BET_VERSION_GAP`, `BET_NOT_FOUND`, таймауты, неизвестные ошибки) — копия в
    `bet.retry` с ключом `retry.<задержка>`, заголовками `CC` (исходный routing key),
    `x-original-routing-key` и `x-retry-attempt`; оригинал подтверждается только после publisher
    confirm копии; попыток не больше числа задержек `RABBITMQ_RETRY_DELAYS_MS`;
  - `PERMANENT` и `BUSINESS_CONFLICT`, а также исчерпанные попытки — явная публикация копии в
    `bet.dlx` с ключом `failed.<тип>` и заголовками `x-error-code`, `x-error-category`,
    `x-retry-attempt`, `x-failed-at`, `x-original-routing-key`, `x-event-id`, затем ACK
    оригинала; если явная публикация не удалась — `nack` без requeue (DLX очереди);
  - `DATABASE_UNAVAILABLE` — не ошибка события: пауза consumer и возврат в очередь без расхода
    попытки (DEC-037); сбой публикации копии — пауза `publisher`.
- Возврат в очередь (`nack(requeue=true)`) — только вместе с паузой consumer: без паузы это
  горячий цикл. Бесконечного requeue нет.
- Обработка последовательная, защита в двух местах (DEC-049): `RABBITMQ_PREFETCH` принимает
  только 1, а `RabbitMQService` выполняет сообщения подписки по одному (`registration.serial`);
  у очереди — `x-single-active-consumer`. Не добавляйте параллельных consumers без
  партиционирования по `betId`.
- Публикация — только через `RabbitMQService`: `mandatory`, publisher confirm, `x-publish-id`.
  Немаршрутизируемая публикация завершается `UnroutableMessageError`, а не успехом (DEC-038).
- У API, Worker и CLI свои пользователи RabbitMQ (DEC-067). Их права — только в
  `infrastructure/rabbitmq/permissions.json`: новый exchange или очередь сначала добавляются туда
  и в тесты `test/unit/rabbitmq/rabbitmq-permissions.spec.ts` и
  `test/integration/rabbitmq-permissions.spec.ts`, иначе процесс получит `ACCESS_REFUSED` (403).
  Топологию объявляет только Worker (`RabbitMQModule.forWorker()`) и только он вызывает
  `consume`; API и CLI (`forApi()`, `forCli()`) пассивно проверяют exchange `bet.events`.
- Новая ошибка получает код в `ErrorCode` и категорию; неизвестные ошибки считаются временными
  с ограниченным числом повторов.
- Логи: дубликат — `info`, ожидание версии, конфликт и пауза consumer — `warn`, ошибка с
  действием `retry` или `dead_letter` — `error`. Значения payload в лог не пишутся.

## Тесты

- Любое изменение поведения сопровождается тестом; исправление ошибки — тестом, который падал
  до исправления.
- Unit (`test/unit`) — без внешней инфраструктуры: расчёт, валидация, переходы и версии,
  классификация ошибок, политика consumer'а, auth-сервисы.
- Integration (`test/integration`) — на реальном PostgreSQL: всё, что зависит от SQL,
  блокировок, транзакций и прав ролей. Сбои на промежуточных шагах — через failpoints в
  тестовых подклассах репозиториев (`test/support/failpoints.ts`), не через production-код.
- E2E (`test/e2e`) — полный путь Producer → RabbitMQ → Worker → PostgreSQL → API. Отказы
  зависимостей — через TCP-прокси (`test/support/tcp-proxy.ts`), служебные операции с брокером —
  `test/support/broker.ts`.
- Игроки в тестах создаются `createTestUser`/`ensurePlayers` (`test/support/players.ts`):
  событие с неизвестным игроком уходит в DLQ.
- Конкурентность доказывается удержанием блокировки и `pg_blocking_pids`, а не задержками
  `sleep`.
- Тесты работают только с инфраструктурой `*_test` (профиль `test` Docker Compose, `.env.test`)
  и никогда не трогают данные разработки.
- Integration и E2E идут строго по одному файлу (`maxWorkers: 1`): не передавайте
  `--maxWorkers`.
- Фикстуры не строятся тем же кодом, который тестируется; новый тест должен падать, если код
  сломать.
- Не отключайте и не пропускайте тесты, чтобы получить зелёный результат.
- Изменили правила алертов — обновите `infrastructure/prometheus/alerts.test.yml`,
  `infrastructure/alertmanager/routes.test.sh` и, если меняются метки или подавление,
  `infrastructure/alertmanager/inhibit.test.sh`.

## Команды

Аргументы скриптам передаются сразу после имени, без `--`. pnpm 10 передаёт `--` в скрипт
буквально: TypeScript-скрипты отбрасывают ведущий `--` (`parseCliArgs`), shell-скрипты — нет.
Новый CLI-скрипт разбирает аргументы через `parseCliArgs` (`apps/api/src/common/utils/cli.util.ts`).

```bash
pnpm install              # зависимости и Prisma Client
docker compose up -d --wait postgres rabbitmq rabbitmq-users   # инфраструктура для pnpm dev
pnpm dev                  # API и Worker в watch-режиме (pnpm dev:api, pnpm dev:worker)
pnpm lint                 # ESLint
pnpm format:check         # Prettier
pnpm typecheck            # TypeScript без сборки
pnpm build                # сборка apps/api и apps/worker
pnpm db:validate          # проверка схемы Prisma
pnpm db:migrate           # применить миграции
pnpm db:diff              # миграции совпадают со схемой (код 2 — нужна миграция)
pnpm test                 # unit-тесты
docker compose --profile test up -d --wait postgres-test rabbitmq-test
pnpm test:integration     # integration-тесты
pnpm test:e2e             # E2E-тесты
pnpm test:alerts          # тесты правил алертов
pnpm test:alert-routing
pnpm test:alert-inhibition
pnpm check:monitoring     # promtool check config и amtool check-config
pnpm dlq:redrive          # dry-run возврата из DLQ; RABBITMQ_URL — пользователь CLI
pnpm reconcile            # сверка журнала и рейтинга (dry-run)
pnpm db:backup            # дамп базы Docker Compose в backups/
pnpm db:restore <файл>    # проверочное восстановление в новую базу
```

Docker Compose: `api`, `worker` и `cli` — один образ `runtime`; миграции — сервис `migrate`
(образ `migrator`), пользователи БД — `db-users`, пользователи RabbitMQ — `rabbitmq-users`.
Скрипты с RabbitMQ (`redrive-dlq`, `publish-settled`, `publish-rollback`, `seed`) — сервисом
`cli`: `docker compose run --rm cli apps/api/dist/scripts/<имя>.js [опции]` (`--no-deps`, если
стек уже поднят; без аргументов — dry-run `dlq:redrive`). Скрипты только с PostgreSQL — в
контейнере с нужной ролью БД: `create-admin` — в `api`, `reconcile` — в `worker`
(`docker compose exec <сервис> node apps/api/dist/scripts/<имя>.js`). Новая переменная конфигурации добавляется в
`.env.example` и в `environment` нужного сервиса `docker-compose.yml`: `.env` в контейнеры целиком
не передаётся, `RABBITMQ_URL` у каждого процесса свой.

Перед коммитом должны проходить lint, format:check, typecheck, build и все тесты.

## Секреты

- Секреты не хранятся в репозитории. `.env` в `.gitignore`; `.env.example` и `.env.test`
  содержат только значения для локального и одноразового тестового окружения. `JWT_SECRET` в
  `.env.example` — заглушка, её заменяют случайным значением. У `JWT_SECRET` и паролей RabbitMQ
  (`RABBITMQ_DEFAULT_PASS`, `RABBITMQ_API_PASSWORD`, `RABBITMQ_WORKER_PASSWORD`,
  `RABBITMQ_CLI_PASSWORD`) значений по умолчанию нет, в том числе в `docker-compose.yml`.
- Учётные данные приходят через переменные окружения. Адрес получателя алертов
  (`ALERT_WEBHOOK_URL`) не пишется в конфигурацию Alertmanager.
- Секреты, строки подключения, пароли, токены и полные payload не попадают в логи, метрики,
  ответы API и тексты ошибок: используйте `describeError` для ошибок, не логируйте
  конфигурацию.
- Health endpoints отдают только статусы, без адресов и текстов ошибок.
- Порты Docker Compose публикуются только на `BIND_ADDRESS` (по умолчанию 127.0.0.1); внутренние
  порты Worker и метрик на хост не публикуются. Swagger и dev-tools в production включаются
  только явно (`SWAGGER_ENABLED`, `DEV_TOOLS_ENABLED`).
- Браузеру не передаются строки подключения к RabbitMQ и PostgreSQL и `JWT_SECRET`; в
  переменные `VITE_*` будущих фронтендов попадает только публичная конфигурация.
