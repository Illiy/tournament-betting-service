# AGENTS.md

Правила для разработчиков и AI coding agents, работающих с Tournament Betting Service.
Запуск, контракты и API — в [README.md](README.md); причины решений — в
[DECISIONS.md](DECISIONS.md). Меняя поведение, обновляйте оба документа и добавляйте запись
`DEC-NNN`, если решение спорное.

## Архитектура

Модульный монолит NestJS. PostgreSQL — источник истины, RabbitMQ — только доставка событий.

- Consumer (`src/modules/events/consumers`) разбирает и проверяет сообщение и решает его
  судьбу (ACK, retry, DLQ). Бизнес-правил в consumers нет. Событие принимается в двух
  форматах: расширенном и исходном формате задания (DEC-016).
- `ConsumptionGuard` (`src/modules/events`) ставит consumers на паузу, пока недоступны
  PostgreSQL или публикация в RabbitMQ, и снимает её после проверки (DEC-037).
- `DeadLetterRedriveService` (`src/modules/events`) возвращает события из DLQ в их очереди:
  команда `npm run dlq:redrive` (DEC-041).
- Handler (`src/modules/events/handlers`) открывает транзакцию, регистрирует `eventId`
  в inbox `processed_events` и вызывает `BetsService`.
- `BetsService` (`src/modules/bets`) меняет ставку, журнал `score_ledger` и агрегат
  `player_scores` через переданный transaction client. Правила переходов —
  `entities/bet-transitions.ts`.
- `ScoringService` (`src/modules/scoring`) — единственное место расчёта и округления очков.
- `LeaderboardRepository` (`src/modules/leaderboard`) — SQL рейтинга, одна read-only
  транзакция `REPEATABLE READ` на ответ.
- `src/infrastructure` — PostgreSQL (Prisma, два пула соединений, `TransactionRunner`),
  RabbitMQ, логи, метрики.

Гарантия: at-least-once доставка, effectively-once бизнес-эффект для каждого `eventId`.
Не заявляйте exactly-once доставку.

## Структура каталогов

| Каталог                                                     | Что там                                                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `src/config`                                                | Загрузка и проверка конфигурации (Joi), курсы валют                                                           |
| `src/common`                                                | Коды ошибок и исключения, фильтр ошибок HTTP, pipes, interceptors, декораторы валидации, утилиты              |
| `src/infrastructure/database`                               | `PrismaService`, `TransactionRunner`, классификация ошибок БД, `migrations/`, `generated/` (не редактировать) |
| `src/infrastructure/rabbitmq`                               | Подключение, топология, публикация, consumers, retry                                                          |
| `src/infrastructure/logger`, `src/infrastructure/metrics`   | Pino, Prometheus                                                                                              |
| `src/modules/<module>`                                      | Бизнес-модули: `bets`, `scoring`, `events`, `leaderboard`                                                     |
| `src/health`                                                | Liveness и readiness                                                                                          |
| `prisma/schema.prisma`                                      | Схема БД                                                                                                      |
| `scripts/`                                                  | CLI: публикация событий, seed, возврат событий из DLQ                                                         |
| `test/unit`, `test/integration`, `test/e2e`, `test/support` | Тесты и их инфраструктура                                                                                     |
| `docker/`                                                   | Конфигурация PostgreSQL, RabbitMQ, Prometheus, Alertmanager, Grafana                                          |

## Naming conventions

- Файлы — kebab-case с ролью: `bets.service.ts`, `bets.repository.ts`,
  `bet-settled.consumer.ts`, `bet-settled-event.dto.ts`, `bet-status.enum.ts`.
- Классы — PascalCase с ролью: `BetsService`, `BetSettledConsumer`, `BetSettledEventDto`.
- Таблицы и колонки — snake_case (`player_scores.total_score`);
  в Prisma-модели — camelCase с `@map`/`@@map`.
- Индексы — `idx_<table>_<purpose>`, уникальные — `uq_<table>_<columns>`, CHECK —
  `chk_<table>_<rule>`.
- События — `bet.<action>`; очереди — `<routing key>.queue`, `<routing key>.retry.queue`.
- Коды ошибок — UPPER_SNAKE_CASE в `src/common/exceptions/error-codes.ts`; новый код
  добавляется туда, а не строкой на месте.
- Метрики — snake_case с единицей и суффиксом типа (`_total`, `_seconds`). Labels — только
  с ограниченным набором значений; `playerId`, `betId`, `eventId` в labels запрещены.
- Комментарии в коде и документация — на русском; идентификаторы, сообщения логов,
  тексты ошибок API и метрик — на английском.

## Правила TypeScript

- `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`,
  `useUnknownInCatchVariables` включены — не отключайте их.
- `any` запрещён (ESLint `no-explicit-any`); для внешних данных используйте `unknown`
  и проверку.
- Промисы не теряются (`no-floating-promises`): `await` или явный `void` с обработкой ошибки.
- Импорты типов — `import type` / `import { type … }`.
- Конфигурация читается только через `appConfig` (`@Inject(appConfig.KEY)`), не через
  `process.env` в бизнес-коде.
- Внешние входные данные (сообщения, заголовки HTTP) проверяются на границе: DTO
  class-validator для событий, pipe для `X-Player-Id`.

## Деньги и очки: запрет `number`

- Денежные суммы, курсы и очки — только decimal.js (`PreciseDecimal` из
  `src/common/utils/decimal.util.ts`) и строки. `number`, `parseFloat`, `Math.round` для них
  запрещены (ESLint запрещает `parseFloat` и `Math.round`).
- В PostgreSQL — `NUMERIC` (`stake`, `win_amount` — `(20,8)`, курс — `(20,10)`, очки — `(20,6)`).
  Значения в SQL передаются строками с `::numeric` и читаются как `::text`.
- Округление выполняется только в `ScoringService` (`ROUND_HALF_UP`, 6 знаков). Не
  округляйте в репозиториях, SQL и конвертере.
- В JSON (события и API) денежные значения и очки — строки.
- Единственное исключение — значения метрик Prometheus (float64): они не являются
  бизнес-данными.

## Prisma и SQL

- Схема — `prisma/schema.prisma`. Изменение схемы — только новой миграцией
  (`npm run prisma:migrate:dev -- --name <name>`); применённые миграции не редактируются.
- CHECK-ограничения Prisma не описывает: добавляйте их SQL-кодом в файл миграции.
- Приложение работает под ролью `tournament_app_access` с минимальными правами (DEC-042).
  Новая таблица или новый вид запроса к таблице получает `GRANT` в той же миграции; журналу
  и inbox — только `INSERT` (и `SELECT`, если он действительно нужен), никогда `UPDATE`
  и `DELETE`. Сценарий добавляется в `test/integration/database-privileges.spec.ts`.
- `src/infrastructure/database/generated` создаётся `prisma generate`; не редактируйте его
  и не добавляйте в Git.
- Запросы, от которых зависят идемпотентность и конкурентность (`ON CONFLICT … RETURNING`,
  `FOR UPDATE`, атомарные обновления счёта), пишутся через `$queryRaw`/`$executeRaw`
  с tagged template. Строки SQL не собираются конкатенацией.
- В `ORDER BY` и `WHERE` квалифицируйте колонки алиасом таблицы (`ps.total_score`): иначе
  PostgreSQL может взять одноимённый алиас из `SELECT` (см. DEC-025).
- Новые запросы рейтинга проверяйте через `EXPLAIN (ANALYZE, BUFFERS)` на объёме
  `npm run seed -- --mode database`.

## Транзакции

- Изменение нескольких бизнес-таблиц (`processed_events`, `bets`, `score_ledger`,
  `player_scores`) — только в одной транзакции через `TransactionRunner.run` и один
  transaction client, переданный во все репозитории. Не используйте `this.prisma` внутри
  бизнес-операции.
- Регистрация `eventId` в `processed_events` — первый шаг той же транзакции. Никогда не
  фиксируйте её отдельной транзакцией.
- Порядок блокировок одинаков везде: `processed_events` → строка ставки (`SELECT … FOR UPDATE`)
  → строка счёта игрока. Новая операция должна соблюдать его.
- Счёт игрока меняется только атомарным SQL: для `CREDIT` — upsert с проверкой границы
  `NUMERIC(20,6)` в `WHERE`, для `DEBIT` — `UPDATE … WHERE total_score >= amount RETURNING`.
  Никаких «прочитать — посчитать в Node.js — записать».
- `score_ledger` только дополняется: `UPDATE` и `DELETE` журнала запрещены. Отмена — новая
  запись `DEBIT`.
- Уровень изоляции бизнес-транзакций — READ COMMITTED; SERIALIZABLE не включается без
  обоснования в DECISIONS.md. Deadlock и serialization failure повторяет `TransactionRunner`
  целиком — не повторяйте отдельные запросы.
- Нарушение инварианта — исключение, которое откатывает всю транзакцию. Не «чините» данные
  молча.
- Пулов два (DEC-036): `PrismaService` сам — пул `events` для транзакций обработки событий,
  `prisma.api` — пул `api` только для чтения в HTTP API и readiness
  (`TransactionRunner.readSnapshot`). Не пишите через `prisma.api` и не читайте рейтинг через
  пул событий: иначе обработка событий снова сможет занять соединения API.
- У каждого соединения есть `lock_timeout` и `statement_timeout`; сработавший таймаут —
  `DATABASE_TIMEOUT`, временная ошибка. Новый SQLSTATE или код Prisma классифицируется
  в `database-errors.ts` и покрывается тестом.
- `DATABASE_POOL_MAX` не меньше 2 × `RABBITMQ_PREFETCH` (проверяется при старте): у каждого
  сообщения в обработке своё соединение. Добавляя consumer, обновите `CONSUMER_COUNT`
  в `validation.schema.ts`.

## Идемпотентность

- У каждого события есть `eventId`; повторное событие не должно давать второго бизнес-эффекта.
- Защита — ограничения БД (`processed_events.event_id`, `score_ledger.event_id`,
  `score_ledger (bet_id, type)`, `bets.bet_id`), а не проверки в TypeScript. Не заменяйте
  их проверкой «существует ли запись».
- `betId` не является идентификатором события. В исходном формате задания идентификатор
  события — свойство AMQP `messageId` (DEC-016).
- Inbox хранит отпечаток содержимого (`payload_hash`, `event-fingerprint.ts`, DEC-040): повтор
  `eventId` с другим содержимым — `EVENT_ID_CONFLICT`, а не дубликат. Новое бизнес-поле
  события добавляется в отпечаток, иначе его изменение под тем же `eventId` сочтут
  дубликатом. Время публикации (`occurredAt`) в отпечаток не входит.
- UUID из внешних данных приводятся к нижнему регистру на границе (`@NormalizeUuid()` в DTO,
  `PlayerIdHeaderPipe`, `messageId` в consumer'е): код сравнивает идентификаторы как строки.
- Rollback списывает сохранённое `bets.score_awarded`, а не пересчитывает очки по курсу.
- Новый тип события получает свой `eventType`, свою очередь, регистрацию в inbox и тест
  на повторную доставку.

## ACK/NACK

- Manual ACK. ACK — только после успешного COMMIT или для дубликата.
- Ошибка до COMMIT — никогда не ACK как успех. Судьба сообщения определяется категорией
  ошибки (`EventProcessingError.category`, `classifyFailure`):
  - временная — копия в retry exchange с `x-retry-attempt` и каноническим routing key типа
    события (`ROUTING_KEY_BY_QUEUE`, не `message.fields.routingKey`, DEC-038); оригинал
    подтверждается только после publisher confirm копии; попыток не больше
    `RABBITMQ_MAX_RETRIES`. Номер попытки читается только у сообщения, вернувшегося из
    retry-очереди своего типа (`x-death` с причиной `expired`): заголовку продюсера не
    доверяйте (DEC-007);
  - постоянная и бизнес-конфликт — `nack` без requeue → DLQ;
  - `DATABASE_UNAVAILABLE` — не ошибка события: пауза consumers
    (`ConsumptionGuard.pauseUntilDatabaseAvailable`) и возврат в очередь без расхода попытки
    (DEC-037);
  - не удалось опубликовать копию — пауза `publisher`
    (`ConsumptionGuard.pauseUntilPublisherRecovers`) и возврат оригинала в очередь.
- Возврат в очередь (`controls.requeue()`, `nack(requeue=true)`) — только вместе с паузой
  consumers: без паузы это горячий цикл.
- Публикация — только через `RabbitMQService.publish`/`publishEvent`: `mandatory`, publisher
  confirm и `x-publish-id`. Немаршрутизируемая публикация завершается
  `UnroutableMessageError`, а не успехом (DEC-038).
- Новая ошибка получает код в `ErrorCode` и категорию; неизвестные ошибки считаются
  временными с ограниченным числом повторов.
- Логи: дубликат — `info`, ожидание settlement, конфликт и пауза consumers — `warn`, ошибка
  с действием `retry` или `dead_letter` — `error`. Значения payload в лог не пишутся.

## Тесты

- Любое изменение поведения сопровождается тестом; исправление ошибки — тестом, который
  падал до исправления.
- Unit (`test/unit`) — без внешней инфраструктуры: расчёт, валидация, переходы,
  классификация ошибок, политика consumer'а.
- Integration (`test/integration`) — на реальном PostgreSQL: всё, что зависит от SQL,
  блокировок и транзакций. Сбои на промежуточных шагах — через failpoints в тестовых
  подклассах репозиториев (`test/support/failpoints.ts`), не через production-код.
- E2E (`test/e2e`) — полный путь Producer → RabbitMQ → Consumer → PostgreSQL → API.
  Отказы зависимостей — через TCP-прокси (`test/support/tcp-proxy.ts`); отказы брокера
  (удалённая очередь, публикация в обход `bet.events`) — через служебное соединение
  `test/support/broker.ts`.
- Конкурентность доказывается удержанием блокировки (`LockHold`) и `pg_blocking_pids`,
  а не задержками `sleep`.
- Тесты работают только с инфраструктурой `*_test` (профиль `test` Docker Compose,
  `.env.test`) и никогда не трогают данные разработки.
- Integration и E2E идут строго по одному файлу (`maxWorkers: 1` в конфигурациях Jest): не
  передавайте `--maxWorkers` — такой запуск останавливается с ошибкой.
- Не отключайте и не пропускайте тесты, чтобы получить зелёный результат.
- Изменили правила алертов — обновите `docker/prometheus/alerts.test.yml`,
  `docker/alertmanager/routes.test.sh` и, если меняются метки или подавление,
  `docker/alertmanager/inhibit.test.sh`.

## Команды

```bash
npm ci                    # зависимости и Prisma Client
npm run lint              # ESLint
npm run format:check      # Prettier
npm run typecheck         # TypeScript без сборки
npm run build             # сборка в dist/
npm test                  # unit-тесты
docker compose --profile test up -d --wait postgres-test rabbitmq-test
npm run test:integration  # integration-тесты
npm run test:e2e          # E2E-тесты
npm run test:alerts       # тесты правил алертов
npm run test:alert-routing
npm run test:alert-inhibition   # подавление warning при critical (Alertmanager)
npm run check:monitoring  # promtool check config и amtool check-config
npm audit --omit=dev --omit=optional --audit-level=moderate   # зависимости образа (DEC-043)
npm run dlq:redrive -- --dry-run   # какие события вернулись бы из DLQ
```

Перед коммитом должны проходить lint, format:check, typecheck, build и все тесты.

## Секреты

- Секреты не хранятся в репозитории. `.env` в `.gitignore`; `.env.example` и `.env.test`
  содержат только значения для локального и одноразового тестового окружения.
- Учётные данные приходят через переменные окружения. Адрес получателя алертов
  (`ALERT_WEBHOOK_URL`) не пишется в конфигурацию Alertmanager.
- Секреты, строки подключения и полные payload не попадают в логи, метрики, ответы API
  и тексты ошибок: используйте `describeError` для ошибок, не логируйте конфигурацию.
- Health endpoints отдают только статусы, без адресов и текстов ошибок.
- Порты Docker Compose публикуются только на `BIND_ADDRESS` (по умолчанию 127.0.0.1); новый
  сервис с портом на хосте следует тому же правилу. Swagger в production включается только
  явно (`SWAGGER_ENABLED`).
