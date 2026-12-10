/**
 * Наполнение тестовыми данными.
 *
 * Режим rabbitmq (по умолчанию) — события идут полным путём
 * Producer → RabbitMQ → Consumer → PostgreSQL:
 *
 *   npm run seed -- --players 20 --bets-per-player 5 [--rollbacks 3]
 *
 * Режим database — массовая вставка согласованных данных прямо в PostgreSQL
 * (ставка SETTLED, processed_events, запись ledger CREDIT, player_scores).
 * Нужен для проверки производительности рейтинга и EXPLAIN (ANALYZE, BUFFERS) (§10.6):
 *
 *   npm run seed -- --mode database --players 100000
 *
 * В контейнере: docker compose exec app node dist/scripts/seed.js [опции]
 */
import { randomInt, randomUUID } from 'node:crypto';

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import {
  CliLogModule,
  parseCliArgs,
  parseIntegerOption,
  runCli,
} from '../src/common/utils/cli.util';
import { configModuleOptions } from '../src/config/configuration';
import type { Prisma } from '../src/infrastructure/database/generated/prisma/client';
import { PrismaService } from '../src/infrastructure/database/prisma.service';
import { LoggerModule } from '../src/infrastructure/logger/logger.module';
import { RabbitMQModule } from '../src/infrastructure/rabbitmq/rabbitmq.module';
import { RabbitMQService } from '../src/infrastructure/rabbitmq/rabbitmq.service';
import type { BetSettledEvent } from '../src/modules/events/interfaces/bet-event.interface';
import { BetEventProducer } from '../src/modules/events/producers/bet-event.producer';

const CONNECTION_TIMEOUT_MS = 10_000;

// Результат CLI печатается в stdout, логи идут в stderr (CliLogModule) и по умолчанию
// только уровня warn и выше. Задаётся до ConfigModule.forRoot(): тот читает .env при
// объявлении модуля. Явно заданный LOG_LEVEL (LOG_LEVEL=info npm run ...) имеет приоритет.
process.env.LOG_LEVEL ??= 'warn';
const DATABASE_BATCH_SIZE = 50_000;
const SEEDED_TABLES = ['bets', 'score_ledger', 'player_scores', 'processed_events'] as const;
const SEED_TRANSACTION_MAX_WAIT_MS = 10_000;
const SEED_TRANSACTION_TIMEOUT_MS = 10 * 60_000;

/** Валюты и размеры выигрышей для режима rabbitmq: все валюты должны быть в CURRENCY_RATES_USD. */
const SAMPLE_WINS: ReadonlyArray<{ currency: string; min: number; max: number; scale: number }> = [
  { currency: 'USD', min: 1, max: 500, scale: 2 },
  { currency: 'EUR', min: 1, max: 500, scale: 2 },
  { currency: 'THB', min: 100, max: 20_000, scale: 2 },
  { currency: 'BTC', min: 0, max: 1, scale: 8 },
];

const { values } = parseCliArgs({
  options: {
    mode: { type: 'string', default: 'rabbitmq' },
    players: { type: 'string' },
    'bets-per-player': { type: 'string' },
    rollbacks: { type: 'string' },
  },
  strict: true,
});

if (values.mode === 'database') {
  @Module({
    imports: [ConfigModule.forRoot(configModuleOptions()), CliLogModule, LoggerModule.forRoot()],
    providers: [PrismaService],
  })
  class SeedDatabaseModule {}

  void runCli(SeedDatabaseModule, async (app) => {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Database seeding is disabled when NODE_ENV=production');
    }
    const players = parseIntegerOption('players', values.players, 100_000);
    const prisma = app.get(PrismaService);
    let inserted = 0;
    while (inserted < players) {
      const batch = Math.min(DATABASE_BATCH_SIZE, players - inserted);
      await seedDatabaseBatch(prisma, batch);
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
    print({ mode: 'database', players: inserted, analyzed });
  });
} else if (values.mode === 'rabbitmq') {
  @Module({
    imports: [
      ConfigModule.forRoot(configModuleOptions()),
      CliLogModule,
      LoggerModule.forRoot(),
      RabbitMQModule,
    ],
    providers: [BetEventProducer],
  })
  class SeedRabbitMQModule {}

  void runCli(SeedRabbitMQModule, async (app) => {
    const players = parseIntegerOption('players', values.players, 20);
    const betsPerPlayer = parseIntegerOption('bets-per-player', values['bets-per-player'], 5);
    const rollbacks = parseIntegerOption('rollbacks', values.rollbacks, 0, 0);

    await app.get(RabbitMQService).waitForConnection(CONNECTION_TIMEOUT_MS);
    const producer = app.get(BetEventProducer);

    const playerIds = Array.from({ length: players }, () => randomUUID());
    const settled: BetSettledEvent[] = [];
    for (const playerId of playerIds) {
      for (let bet = 0; bet < betsPerPlayer; bet += 1) {
        const sample = SAMPLE_WINS[randomInt(SAMPLE_WINS.length)] ?? SAMPLE_WINS[0]!;
        settled.push(
          await producer.publishSettled({
            playerId,
            currency: sample.currency,
            stake: '10.00',
            winAmount: randomAmount(sample.min, sample.max, sample.scale),
          }),
        );
      }
    }
    const rolledBack = settled.slice(0, Math.min(rollbacks, settled.length));
    for (const event of rolledBack) {
      await producer.publishRollback({ betId: event.betId, playerId: event.playerId });
    }
    print({
      mode: 'rabbitmq',
      settledEvents: settled.length,
      rollbackEvents: rolledBack.length,
      samplePlayerId: playerIds[0],
    });
  });
} else {
  process.stderr.write('Error: --mode must be "rabbitmq" or "database"\n');
  process.exitCode = 1;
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
async function seedDatabaseBatch(prisma: PrismaService, size: number): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL statement_timeout = 0');
      await insertBatch(tx, size);
    },
    { maxWait: SEED_TRANSACTION_MAX_WAIT_MS, timeout: SEED_TRANSACTION_TIMEOUT_MS },
  );
}

async function insertBatch(tx: Prisma.TransactionClient, size: number): Promise<void> {
  await tx.$executeRaw`
    WITH generated AS MATERIALIZED (
        SELECT
            gen_random_uuid() AS bet_id,
            gen_random_uuid() AS player_id,
            gen_random_uuid() AS event_id,
            round((random() * 100000)::numeric, 2) AS win_amount
        FROM generate_series(1, ${size}::int)
    ),
    processed AS (
        INSERT INTO processed_events (event_id, event_type)
        SELECT event_id, 'bet.settled' FROM generated
    ),
    inserted_bets AS (
        INSERT INTO bets (
            bet_id, player_id, currency, stake, win_amount,
            exchange_rate_usd, score_awarded, status, event_version, settled_at
        )
        SELECT bet_id, player_id, 'USD', 10, win_amount, 1, win_amount, 'SETTLED', 1, NOW()
        FROM generated
    ),
    ledger AS (
        INSERT INTO score_ledger (player_id, bet_id, event_id, type, amount)
        SELECT player_id, bet_id, event_id, 'CREDIT', win_amount FROM generated
    )
    INSERT INTO player_scores (player_id, total_score, updated_at)
    SELECT player_id, win_amount, NOW() FROM generated
    ON CONFLICT (player_id) DO UPDATE
    SET total_score = player_scores.total_score + EXCLUDED.total_score,
        updated_at = NOW()`;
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
