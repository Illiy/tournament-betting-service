/**
 * Публикация тестового события `bet.rollback` в RabbitMQ (exchange `bet.events`).
 *
 *   npm run publish:rollback -- --bet <betId> --player <playerId>
 *   npm run publish:rollback -- --bet <betId> --player <playerId> --repeat 2   # повторная доставка
 *   npm run publish:rollback -- --bet <betId> --player <playerId> --format original  # исходный формат
 *   npm run publish:rollback -- --payload '{"eventType":"bet.rollback"}'       # некорректное событие → DLQ
 *
 * betId и playerId берутся из вывода publish:settled. По умолчанию eventVersion = 2.
 * --format original публикует только betId и playerId: eventId передаётся в AMQP messageId (DEC-016).
 * В контейнере: docker compose exec app node dist/scripts/publish-rollback.js [опции]
 */

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import {
  CliLogModule,
  parseChoiceOption,
  parseCliArgs,
  parseIntegerOption,
  parseJsonOption,
  runCli,
} from '../src/common/utils/cli.util';
import { configModuleOptions } from '../src/config/configuration';
import { LoggerModule } from '../src/infrastructure/logger/logger.module';
import { ROUTING_KEYS } from '../src/infrastructure/rabbitmq/rabbitmq.constants';
import { RabbitMQModule } from '../src/infrastructure/rabbitmq/rabbitmq.module';
import { RabbitMQService } from '../src/infrastructure/rabbitmq/rabbitmq.service';
import {
  BetEventProducer,
  EVENT_FORMATS,
} from '../src/modules/events/producers/bet-event.producer';

const CONNECTION_TIMEOUT_MS = 10_000;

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
  providers: [BetEventProducer],
})
class PublishRollbackModule {}

const { values } = parseCliArgs({
  options: {
    'event-id': { type: 'string' },
    bet: { type: 'string' },
    player: { type: 'string' },
    version: { type: 'string' },
    'occurred-at': { type: 'string' },
    repeat: { type: 'string' },
    format: { type: 'string' },
    payload: { type: 'string' },
  },
  strict: true,
});

void runCli(PublishRollbackModule, async (app) => {
  await app.get(RabbitMQService).waitForConnection(CONNECTION_TIMEOUT_MS);
  const producer = app.get(BetEventProducer);
  const repeat = parseIntegerOption('repeat', values.repeat, 1);
  const format = parseChoiceOption('format', values.format, EVENT_FORMATS, 'extended');

  if (values.payload !== undefined) {
    const payload = parseJsonOption('payload', values.payload);
    for (let attempt = 0; attempt < repeat; attempt += 1) {
      await producer.publishRaw(ROUTING_KEYS.rollback, payload);
    }
    print({ routingKey: ROUTING_KEYS.rollback, published: repeat, payload });
    return;
  }

  if (values.bet === undefined || values.player === undefined) {
    throw new Error('--bet and --player are required (take them from the publish:settled output)');
  }
  const event = BetEventProducer.rollback({
    eventId: values['event-id'],
    betId: values.bet,
    playerId: values.player,
    eventVersion:
      values.version === undefined ? undefined : parseIntegerOption('version', values.version, 1),
    occurredAt: values['occurred-at'],
  });
  for (let attempt = 0; attempt < repeat; attempt += 1) {
    await producer.publish(event, { format });
  }
  // Исходный формат: payload без полей расширения и messageId, по которому сервис узнает событие.
  print(
    format === 'original'
      ? { messageId: event.eventId, payload: BetEventProducer.original(event) }
      : event,
  );
});

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
