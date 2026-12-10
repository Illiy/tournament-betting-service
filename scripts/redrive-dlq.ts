/**
 * Просмотр DLQ и безопасный replay событий в `bet.events` (§29.4, DEC-041).
 *
 *   pnpm dlq:redrive                                          # dry-run: показать, что было бы возвращено
 *   pnpm dlq:redrive -- --queue settled --error-code RATE_SNAPSHOT_NOT_FOUND
 *   pnpm dlq:redrive -- --event-id <uuid>                     # одно событие
 *   pnpm dlq:redrive -- --bet <uuid>                          # события одной ставки
 *   pnpm dlq:redrive -- --confirm --reason "rates fixed, incident #12" --actor ops@example.com \
 *     [--limit 50] [--queue rollback] [--error-code ...]      # реальный replay
 *
 * DLQ по типу события: bet.settled.dlq и bet.rollback.dlq (§29.1); по умолчанию просматриваются
 * обе. Код ошибки — заголовок x-error-code копии в DLQ (у копий, попавших в DLQ через DLX
 * очереди, — x-last-error-code, если событие уходило на retry).
 *
 * По умолчанию команда ничего не меняет. Реальный replay — только с --confirm, --reason и
 * --actor: запись в admin_audit_log (кто, когда, почему, фильтры) делается до возврата первого
 * сообщения. eventId не меняется: уже применённое событие станет дубликатом (идемпотентность).
 * Возвращайте события только после устранения причины: иначе они снова окажутся в DLQ.
 *
 * Один запуск берёт из каждой DLQ не больше сообщений, чем в ней было в начале: событие, которое
 * после replay снова не прошло обработку, возвращается в DLQ новой копией (x-redrive-count + 1)
 * и ждёт следующего запуска.
 *
 * В контейнере — сервис cli: у его пользователя RabbitMQ есть чтение DLQ, у Worker-а и API нет
 * (`--no-deps`, если стек уже поднят):
 *   docker compose run --rm cli apps/api/dist/scripts/redrive-dlq.js [опции]
 * Отчёт печатается в stdout в виде JSON (без payload).
 */

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { isAnyUuid } from '../apps/api/src/common/decorators/validation.decorators';
import {
  CliLogModule,
  parseChoiceOption,
  parseCliArgs,
  parseIntegerOption,
  runCli,
  useCliLogLevel,
} from '../apps/api/src/common/utils/cli.util';
import { configModuleOptions } from '../apps/api/src/config/configuration';
import { PrismaService } from '../apps/api/src/infrastructure/database/prisma.service';
import { LoggerModule } from '../apps/api/src/infrastructure/logger/logger.module';
import { RabbitMQModule } from '../apps/api/src/infrastructure/rabbitmq/rabbitmq.module';
import {
  DEAD_LETTER_QUEUE_KINDS,
  DeadLetterRedriveService,
} from '../apps/api/src/modules/events/dead-letter-redrive.service';

const DEFAULT_LIMIT = 100;
const DEFAULT_SCAN_LIMIT = 10_000;

// Результат CLI печатается в stdout, логи идут в stderr (CliLogModule) и по умолчанию
// только уровня warn и выше; подробнее — CLI_LOG_LEVEL=info npm run ...
useCliLogLevel();

@Module({
  imports: [
    ConfigModule.forRoot(configModuleOptions('cli')),
    CliLogModule,
    LoggerModule.forRoot(),
    RabbitMQModule.forCli(),
  ],
  providers: [PrismaService, DeadLetterRedriveService],
})
class RedriveDlqModule {}

const { values } = parseCliArgs({
  options: {
    limit: { type: 'string' },
    scan: { type: 'string' },
    queue: { type: 'string' },
    'error-code': { type: 'string' },
    'event-id': { type: 'string' },
    bet: { type: 'string' },
    confirm: { type: 'boolean', default: false },
    reason: { type: 'string' },
    actor: { type: 'string' },
    // Совместимость: dry-run и так режим по умолчанию.
    'dry-run': { type: 'boolean', default: false },
  },
  strict: true,
});

void runCli(RedriveDlqModule, async (app) => {
  const limit = parseIntegerOption('limit', values.limit, DEFAULT_LIMIT);
  const scanLimit = parseIntegerOption('scan', values.scan, DEFAULT_SCAN_LIMIT);
  const queue =
    values.queue === undefined
      ? undefined
      : parseChoiceOption('queue', values.queue, DEAD_LETTER_QUEUE_KINDS, 'settled');
  const errorCode = values['error-code'];
  if (errorCode !== undefined && !/^[A-Z][A-Z0-9_]{1,63}$/.test(errorCode)) {
    throw new Error('--error-code must be an error code such as BET_NOT_FOUND');
  }
  const eventId = uuidOption('event-id', values['event-id']);
  const betId = uuidOption('bet', values.bet);

  const replay = values.confirm === true && values['dry-run'] !== true;
  if (values.confirm === true && values['dry-run'] === true) {
    throw new Error('--confirm and --dry-run cannot be used together');
  }
  if (replay && (!values.reason?.trim() || !values.actor?.trim())) {
    throw new Error('Replay requires --reason "<why>" and --actor "<who>" together with --confirm');
  }
  if (!replay && (values.reason !== undefined || values.actor !== undefined)) {
    process.stderr.write('Dry run: --reason and --actor are used only with --confirm\n');
  }

  // Соединения с RabbitMQ команда ждёт сама (не дольше 10 секунд).
  const report = await app.get(DeadLetterRedriveService).redrive({
    limit,
    scanLimit,
    queue,
    errorCode,
    eventId,
    betId,
    dryRun: !replay,
    authorization: replay ? { actor: values.actor ?? '', reason: values.reason ?? '' } : undefined,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!replay && report.wouldRedrive > 0) {
    process.stderr.write(
      'Dry run: nothing was replayed. To replay, add --confirm --reason "<why>" --actor "<who>"\n',
    );
  }
});

function uuidOption(name: string, value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isAnyUuid(value)) {
    throw new Error(`--${name} must be a UUID`);
  }
  return value.toLowerCase();
}
