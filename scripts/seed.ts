/**
 * Наполнение тестовыми данными.
 *
 * Режим rabbitmq (по умолчанию) — сначала регистрируются демо-игроки (users + нулевая строка
 * player_scores в одной транзакции, пароль — Argon2id одного демо-пароля, он печатается в
 * отчёте), затем события идут полным путём Producer → RabbitMQ → Worker → PostgreSQL в порядке
 * версий: settlement каждой ставки (betVersion 1), затем rollback части ставок (betVersion 2).
 *
 *   pnpm seed -- --players 20 --bets-per-player 5 [--rollbacks 3] [--password "<демо-пароль>"]
 *
 * Режим database — массовая вставка согласованных данных прямо в PostgreSQL
 * (игрок, ставка SETTLED, processed_events, запись ledger CREDIT, player_scores).
 * Нужен для проверки производительности рейтинга и EXPLAIN (ANALYZE, BUFFERS) (§10.6):
 *
 *   pnpm seed -- --mode database --players 100000
 *
 * Права ролей БД (§33): игроков создаёт роль API (INSERT users, player_scores), поэтому в
 * Docker Compose режим rabbitmq запускается сервисом cli: PostgreSQL — пользователь API,
 * RabbitMQ — пользователь CLI (публикация в bet.events; `--no-deps`, если стек уже поднят):
 *   docker compose run --rm cli apps/api/dist/scripts/seed.js [опции]
 * Режим database пишет и ставки, и пользователей — ему нужен владелец схемы (DATABASE_URL
 * из .env при запуске с хоста).
 */
import { randomBytes, randomInt } from 'node:crypto';

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import {
  CliLogModule,
  parseCliArgs,
  parseIntegerOption,
  runCli,
  useCliLogLevel,
} from '../apps/api/src/common/utils/cli.util';
import { configModuleOptions } from '../apps/api/src/config/configuration';
import type { Prisma } from '../apps/api/src/infrastructure/database/generated/prisma/client';
import { PrismaService } from '../apps/api/src/infrastructure/database/prisma.service';
import { LoggerModule } from '../apps/api/src/infrastructure/logger/logger.module';
import { RabbitMQModule } from '../apps/api/src/infrastructure/rabbitmq/rabbitmq.module';
import { RabbitMQService } from '../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import { PasswordHasher } from '../apps/api/src/modules/auth/password-hasher.service';
import type { BetSettledEvent } from '../apps/api/src/modules/events/interfaces/bet-event.interface';
import { BetEventProducer } from '../apps/api/src/modules/events/producers/bet-event.producer';

const CONNECTION_TIMEOUT_MS = 10_000;

// Результат CLI печатается в stdout, логи идут в stderr (CliLogModule) и по умолчанию
// только уровня warn и выше; подробнее — CLI_LOG_LEVEL=info npm run ...
useCliLogLevel();
const DATABASE_BATCH_SIZE = 50_000;
const SEEDED_TABLES = [
  'users',
  'bets',
  'score_ledger',
  'player_scores',
  'processed_events',
] as const;
const SEED_TRANSACTION_MAX_WAIT_MS = 10_000;
const SEED_TRANSACTION_TIMEOUT_MS = 10 * 60_000;

/** Демо-пароль по умолчанию: не короче минимальной длины пароля (§23.9). */
const DEFAULT_DEMO_PASSWORD = 'demo-player-password';
const MIN_PASSWORD_LENGTH = 12;
/** Сколько игроков показать в отчёте: остальные создаются с тем же шаблоном email. */
const REPORTED_PLAYERS = 5;

/**
 * Валюты и размеры выигрышей для режима rabbitmq: все валюты должны быть в CURRENCY_RATES_USD
 * и CURRENCY_SCALES. winAmount — чистый выигрыш (net), stake из него не вычитается (§5.1).
 */
const SAMPLE_WINS: ReadonlyArray<{ currency: string; min: number; max: number; scale: number }> = [
  { currency: 'USD', min: 0, max: 500, scale: 2 },
  { currency: 'EUR', min: 0, max: 500, scale: 2 },
  { currency: 'THB', min: 0, max: 20_000, scale: 2 },
  { currency: 'BTC', min: 0, max: 0, scale: 8 },
];

const { values } = parseCliArgs({
  options: {
    mode: { type: 'string', default: 'rabbitmq' },
    players: { type: 'string' },
    'bets-per-player': { type: 'string' },
    rollbacks: { type: 'string' },
    password: { type: 'string' },
  },
  strict: true,
});

interface SeededPlayer {
  id: string;
  email: string;
}

if (values.mode === 'database') {
  @Module({
    imports: [
      ConfigModule.forRoot(configModuleOptions('cli')),
      CliLogModule,
      LoggerModule.forRoot(),
    ],
    providers: [PrismaService],
  })
  class SeedDatabaseModule {}

  void runCli(SeedDatabaseModule, async (app) => {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Database seeding is disabled when NODE_ENV=production');
    }
    const players = parseIntegerOption('players', values.players, 100_000);
    const password = demoPassword(values.password);
    const prisma = app.get(PrismaService);
    const rateConfigVersion = await usdRateConfigVersion(prisma);
    // Один hash на всех: Argon2id на каждого из 100 000 игроков занял бы десятки минут.
    const passwordHash = await new PasswordHasher().hash(password);
    let inserted = 0;
    while (inserted < players) {
      const batch = Math.min(DATABASE_BATCH_SIZE, players - inserted);
      await seedDatabaseBatch(prisma, batch, passwordHash, rateConfigVersion);
      inserted += batch;
      process.stderr.write(`Inserted ${inserted}/${players} players\n`);
    }
    // ANALYZE — право владельца таблиц (привилегия MAINTAIN). Под ролью приложения (DEC-042)
    // PostgreSQL пропустил бы таблицы, а его WARNING клиент не показывает: проверяем сами.
    const analyzed = await canAnalyze(prisma);
    if (analyzed) {
      await prisma.$executeRawUnsafe(`ANALYZE ${SEEDED_TABLES.join(', ')}`);
    } else {
      process.stderr.write(
        'Warning: ANALYZE skipped: only the owner of the tables may run it. ' +
          'Autovacuum will update the statistics; to do it now, run ANALYZE as the owner ' +
          '(README, section Seed).\n',
      );
    }
    print({
      mode: 'database',
      players: inserted,
      emailPattern: 'seed-<playerId>@example.test',
      demoPassword: password,
      rateConfigVersion,
      analyzed,
    });
  });
} else if (values.mode === 'rabbitmq') {
  @Module({
    imports: [
      ConfigModule.forRoot(configModuleOptions('cli')),
      CliLogModule,
      LoggerModule.forRoot(),
      RabbitMQModule.forCli(),
    ],
    providers: [PrismaService, BetEventProducer],
  })
  class SeedRabbitMQModule {}

  void runCli(SeedRabbitMQModule, async (app) => {
    const playerCount = parseIntegerOption('players', values.players, 20);
    const betsPerPlayer = parseIntegerOption('bets-per-player', values['bets-per-player'], 5);
    const rollbacks = parseIntegerOption('rollbacks', values.rollbacks, 0, 0);
    const password = demoPassword(values.password);

    await app.get(RabbitMQService).waitForConnection(CONNECTION_TIMEOUT_MS);
    const producer = app.get(BetEventProducer);

    // Игроки до событий: событие для незарегистрированного игрока уходит в DLQ (PLAYER_NOT_FOUND).
    const players = await createPlayers(app.get(PrismaService), playerCount, password);

    // Публикация последовательная, с publisher confirm: события одной ставки идут в порядке
    // betVersion (§27.3) — settlement (1) всех ставок раньше rollback (2).
    const settled: BetSettledEvent[] = [];
    for (const player of players) {
      for (let bet = 0; bet < betsPerPlayer; bet += 1) {
        const sample = SAMPLE_WINS[randomInt(SAMPLE_WINS.length)] ?? SAMPLE_WINS[0]!;
        settled.push(
          await producer.publishSettled({
            playerId: player.id,
            betVersion: 1,
            currency: sample.currency,
            stake: sample.scale === 8 ? '0.00100000' : '10.00',
            winAmount: randomAmount(sample.min, sample.max, sample.scale),
          }),
        );
      }
    }
    const rolledBack = settled.slice(0, Math.min(rollbacks, settled.length));
    for (const event of rolledBack) {
      await producer.publishRollback({
        betId: event.betId,
        playerId: event.playerId,
        betVersion: event.betVersion + 1,
      });
    }
    print({
      mode: 'rabbitmq',
      players: players.length,
      demoPassword: password,
      samplePlayers: players.slice(0, REPORTED_PLAYERS),
      settledEvents: settled.length,
      rollbackEvents: rolledBack.length,
    });
  });
} else {
  process.stderr.write('Error: --mode must be "rabbitmq" or "database"\n');
  process.exitCode = 1;
}

function demoPassword(value: string | undefined): string {
  const password = value ?? DEFAULT_DEMO_PASSWORD;
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`--password must be at least ${MIN_PASSWORD_LENGTH} characters long`);
  }
  return password;
}

/**
 * Регистрация демо-игроков (§23.3.1): пользователь PLAYER и его нулевая строка рейтинга —
 * одним запросом, то есть одной транзакцией. Email уникален для запуска: seed можно повторять.
 */
async function createPlayers(
  prisma: PrismaService,
  count: number,
  password: string,
): Promise<SeededPlayer[]> {
  const passwordHash = await new PasswordHasher().hash(password);
  const runId = randomBytes(4).toString('hex');
  const emails = Array.from(
    { length: count },
    (_, index) => `seed-${runId}-${index + 1}@example.test`,
  );
  const rows = await prisma.$queryRaw<SeededPlayer[]>`
    WITH inserted AS (
        INSERT INTO users (email, password_hash, role)
        SELECT email, ${passwordHash}, 'PLAYER'::user_role
        FROM unnest(${emails}::text[]) AS email
        RETURNING id, email
    ),
    scores AS (
        INSERT INTO player_scores (player_id, total_score, updated_at)
        SELECT id, 0, NOW() FROM inserted
    )
    SELECT id::text AS id, email FROM inserted
  `;
  const byEmail = new Map(rows.map((row) => [row.email, row]));
  return emails.map((email) => {
    const player = byEmail.get(email);
    if (!player) {
      throw new Error(`Player ${email} was not created`);
    }
    return player;
  });
}

/** Версия snapshot курсов, действующая сейчас (её регистрирует Worker при старте, §28.2). */
async function usdRateConfigVersion(prisma: PrismaService): Promise<string> {
  const rows = await prisma.$queryRaw<Array<{ version: string }>>`
    SELECT rate_config_version AS version
    FROM currency_rate_snapshots
    WHERE currency = 'USD' AND effective_from <= NOW()
    ORDER BY effective_from DESC
    LIMIT 1
  `;
  const version = rows[0]?.version;
  if (version === undefined) {
    throw new Error(
      'No currency rate snapshot is registered yet: start the Worker once, it registers CURRENCY_RATES_USD',
    );
  }
  return version;
}

/** Может ли текущий пользователь выполнить ANALYZE всех заполненных таблиц (MAINTAIN, PostgreSQL 17+). */
async function canAnalyze(prisma: PrismaService): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ allowed: boolean | null }>>`
    SELECT bool_and(has_table_privilege(format('%I.%I', schemaname, tablename), 'MAINTAIN'))
      AS allowed
    FROM pg_tables
    WHERE schemaname = current_schema() AND tablename = ANY(${[...SEEDED_TABLES]}::text[])
  `;
  return rows[0]?.allowed === true;
}

/**
 * Одна транзакция: N игроков по одной рассчитанной ставке в USD (курс 1, очки = выигрыш).
 * Данные согласованы так же, как при обработке событий: сумма ledger = player_scores.
 *
 * Пакет вставляется одним запросом, который может идти дольше statement_timeout сервиса
 * (DATABASE_STATEMENT_TIMEOUT_MS): для этой транзакции ограничение снимается.
 */
async function seedDatabaseBatch(
  prisma: PrismaService,
  size: number,
  passwordHash: string,
  rateConfigVersion: string,
): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL statement_timeout = 0');
      await insertBatch(tx, size, passwordHash, rateConfigVersion);
    },
    { maxWait: SEED_TRANSACTION_MAX_WAIT_MS, timeout: SEED_TRANSACTION_TIMEOUT_MS },
  );
}

/**
 * payload_hash записанных так событий — SHA-256 их eventId, а не канонического payload:
 * эти события никогда не публиковались, и опубликовать их снова с тем же eventId нельзя
 * (EVENT_ID_CONFLICT) — для теста производительности рейтинга это не нужно.
 */
async function insertBatch(
  tx: Prisma.TransactionClient,
  size: number,
  passwordHash: string,
  rateConfigVersion: string,
): Promise<void> {
  await tx.$executeRaw`
    WITH generated AS MATERIALIZED (
        SELECT
            gen_random_uuid() AS bet_id,
            gen_random_uuid() AS player_id,
            gen_random_uuid() AS event_id,
            round((random() * 100000)::numeric, 2) AS win_amount
        FROM generate_series(1, ${size}::int)
    ),
    inserted_users AS (
        INSERT INTO users (id, email, password_hash, role)
        SELECT player_id, 'seed-' || player_id::text || '@example.test', ${passwordHash},
               'PLAYER'::user_role
        FROM generated
    ),
    processed AS (
        INSERT INTO processed_events (
            event_id, event_type, payload_hash, schema_version, bet_id, bet_version
        )
        SELECT event_id, 'bet.settled', encode(sha256(convert_to(event_id::text, 'UTF8')), 'hex'),
               1, bet_id, 1
        FROM generated
    ),
    inserted_bets AS (
        INSERT INTO bets (
            bet_id, player_id, currency, stake, win_amount, exchange_rate_usd,
            rate_config_version, score_awarded, status, bet_version, settled_at
        )
        SELECT bet_id, player_id, 'USD', 10, win_amount, 1, ${rateConfigVersion}, win_amount,
               'SETTLED', 1, NOW()
        FROM generated
    ),
    ledger AS (
        INSERT INTO score_ledger (player_id, bet_id, event_id, type, amount)
        SELECT player_id, bet_id, event_id, 'CREDIT', win_amount FROM generated
    )
    INSERT INTO player_scores (player_id, total_score, updated_at)
    SELECT player_id, win_amount, NOW() FROM generated`;
}

/** Случайная сумма с заданной точностью, строкой (без арифметики number над деньгами). */
function randomAmount(min: number, max: number, scale: number): string {
  const integer = randomInt(min, max + 1);
  const fraction = scale > 0 ? `.${String(randomInt(0, 10 ** scale)).padStart(scale, '0')}` : '';
  return `${integer}${fraction}`;
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
