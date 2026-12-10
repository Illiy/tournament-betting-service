/**
 * Публикация тестового события `bet.settled` в RabbitMQ (exchange `bet.events`).
 *
 *   npm run publish:settled -- --currency EUR --win 100.00
 *   npm run publish:settled -- --player <uuid> --bet <uuid> --stake 10 --win 25.50
 *   npm run publish:settled -- --repeat 3              # одно событие трижды (идемпотентность)
 *   npm run publish:settled -- --count 5               # пять разных ставок
 *   npm run publish:settled -- --format original       # исходный формат задания (DEC-016)
 *   npm run publish:settled -- --payload '{"eventType":"bet.settled"}'  # некорректное событие → DLQ
 *
 * --format original публикует payload без eventId, eventType, eventVersion и occurredAt:
 * eventId передаётся в AMQP messageId, время события — в AMQP timestamp.
 *
 * В контейнере: docker compose exec app node dist/scripts/publish-settled.js [опции]
 * Опубликованные события печатаются в stdout в виде JSON.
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
import type { BetSettledEvent } from '../src/modules/events/interfaces/bet-event.interface';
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
class PublishSettledModule {}

const { values } = parseCliArgs({
  options: {
    'event-id': { type: 'string' },
    bet: { type: 'string' },
    player: { type: 'string' },
    currency: { type: 'string', default: 'USD' },
    stake: { type: 'string', default: '10.00' },
    win: { type: 'string', default: '25.50' },
    version: { type: 'string' },
    'occurred-at': { type: 'string' },
    'settled-at': { type: 'string' },
    count: { type: 'string' },
    repeat: { type: 'string' },
    format: { type: 'string' },
    payload: { type: 'string' },
  },
  strict: true,
});

void runCli(PublishSettledModule, async (app) => {
  await app.get(RabbitMQService).waitForConnection(CONNECTION_TIMEOUT_MS);
  const producer = app.get(BetEventProducer);
  const repeat = parseIntegerOption('repeat', values.repeat, 1);
  const format = parseChoiceOption('format', values.format, EVENT_FORMATS, 'extended');

  if (values.payload !== undefined) {
    const payload = parseJsonOption('payload', values.payload);
    for (let attempt = 0; attempt < repeat; attempt += 1) {
      await producer.publishRaw(ROUTING_KEYS.settled, payload);
    }
    print({ routingKey: ROUTING_KEYS.settled, published: repeat, payload });
    return;
  }

  const count = parseIntegerOption('count', values.count, 1);
  const events: BetSettledEvent[] = [];
  for (let index = 0; index < count; index += 1) {
    const event = BetEventProducer.settled({
      eventId: count === 1 ? values['event-id'] : undefined,
      betId: values.bet,
      playerId: values.player,
      currency: values.currency,
      stake: values.stake,
      winAmount: values.win,
      eventVersion:
        values.version === undefined ? undefined : parseIntegerOption('version', values.version, 1),
      occurredAt: values['occurred-at'],
      settledAt: values['settled-at'],
    });
    for (let attempt = 0; attempt < repeat; attempt += 1) {
      await producer.publish(event, { format });
    }
    events.push(event);
  }
  const printed = events.map((event) => describePublished(event, format));
  print(printed.length === 1 ? printed[0] : printed);
});

/** Исходный формат: payload без полей расширения и messageId, по которому сервис узнает событие. */
function describePublished(event: BetSettledEvent, format: string): unknown {
  return format === 'original'
    ? { messageId: event.eventId, payload: BetEventProducer.original(event) }
    : event;
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
