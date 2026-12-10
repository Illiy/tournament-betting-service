/**
 * Возврат событий из DLQ (`bet.events.dlq`) в их исходные очереди (DEC-041).
 *
 *   npm run dlq:redrive -- --dry-run                         # показать, что было бы возвращено
 *   npm run dlq:redrive -- --limit 50                        # вернуть не больше 50 событий
 *   npm run dlq:redrive -- --queue settled                   # только из bet.settled.queue
 *   npm run dlq:redrive -- --error-code BET_NOT_FOUND        # только с этим кодом последней ошибки
 *
 * Код ошибки берётся из заголовка x-last-error-code: он есть у событий, которые уходили на
 * retry. События, отклонённые сразу (например, VALIDATION_FAILED), этого заголовка не имеют
 * и под фильтр --error-code не попадают.
 *
 * Возвращайте события только после устранения причины: иначе они снова окажутся в DLQ.
 * В контейнере: docker compose exec app node dist/scripts/redrive-dlq.js [опции]
 * Отчёт печатается в stdout в виде JSON.
 */

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import {
  CliLogModule,
  parseChoiceOption,
  parseCliArgs,
  parseIntegerOption,
  runCli,
} from '../src/common/utils/cli.util';
import { configModuleOptions } from '../src/config/configuration';
import { LoggerModule } from '../src/infrastructure/logger/logger.module';
import { QUEUES } from '../src/infrastructure/rabbitmq/rabbitmq.constants';
import { RabbitMQModule } from '../src/infrastructure/rabbitmq/rabbitmq.module';
import { DeadLetterRedriveService } from '../src/modules/events/dead-letter-redrive.service';

const DEFAULT_LIMIT = 100;
const DEFAULT_SCAN_LIMIT = 10_000;

const QUEUE_CHOICES = ['settled', 'rollback'] as const;

// Результат CLI печатается в stdout, логи идут в stderr (CliLogModule) и по умолчанию
// только уровня warn и выше. Задаётся до ConfigModule.forRoot(): тот читает .env при
// объявлении модуля. Явно заданный LOG_LEVEL (LOG_LEVEL=info npm run ...) имеет приоритет.
process.env.LOG_LEVEL ??= 'warn';

@Module({
  imports: [
    ConfigModule.forRoot(configModuleOptions()),
    CliLogModule,
    LoggerModule.forRoot(),
    RabbitMQModule,
  ],
  providers: [DeadLetterRedriveService],
})
class RedriveDlqModule {}

const { values } = parseCliArgs({
  options: {
    limit: { type: 'string' },
    scan: { type: 'string' },
    queue: { type: 'string' },
    'error-code': { type: 'string' },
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
      : QUEUES[parseChoiceOption('queue', values.queue, QUEUE_CHOICES, 'settled')];
  const errorCode = values['error-code'];
  if (errorCode !== undefined && !/^[A-Z][A-Z_]{1,63}$/.test(errorCode)) {
    throw new Error('--error-code must be an error code such as BET_NOT_FOUND');
  }

  // Соединения с RabbitMQ команда ждёт сама (не дольше 10 секунд).
  const report = await app.get(DeadLetterRedriveService).redrive({
    limit,
    scanLimit,
    queue,
    errorCode,
    dryRun: values['dry-run'] === true,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
});
