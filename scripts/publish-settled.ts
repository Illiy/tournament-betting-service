/**
 * Публикация тестового события `bet.settled` в RabbitMQ (exchange `bet.events`, §29.2).
 *
 *   npm run publish:settled -- --player <uuid> --currency EUR --stake 50.00 --win 70.50
 *   npm run publish:settled -- --player <uuid> --bet <uuid> --version 1
 *   npm run publish:settled -- --player <uuid> --repeat 3     # одно событие трижды (идемпотентность)
 *   npm run publish:settled -- --player <uuid> --count 5      # пять разных ставок
 *   npm run publish:settled -- --player <uuid> --format original  # исходный формат задания
 *   npm run publish:settled -- --payload '{"eventType":"bet.settled"}'  # некорректное событие → DLQ
 *
 * Контракт v1.4 (§5.1, §27): schemaVersion 1, betVersion (settlement новой ставки — 1),
 * winAmount — ЧИСТЫЙ выигрыш (net): при ставке 50.00 и выплате 120.50 winAmount = 70.50.
 * playerId должен быть зарегистрированным PLAYER (иначе PLAYER_NOT_FOUND → DLQ): возьмите его
 * из вывода `npm run seed` или из регистрации.
 *
 * --format original публикует payload без eventId, eventType, schemaVersion, betVersion и
 * occurredAt: eventId передаётся в AMQP messageId, betVersion — в заголовке x-bet-version,
 * время события — в AMQP timestamp.
 *
 * В контейнере — сервис cli со своим пользователем RabbitMQ (`--no-deps`, если стек уже поднят):
 *   docker compose run --rm cli apps/api/dist/scripts/publish-settled.js [опции]
 * Результат публикации печатается в stdout в виде JSON; брокер не принял событие — код выхода 1.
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
  useCliLogLevel,
} from '../apps/api/src/common/utils/cli.util';
import { configModuleOptions } from '../apps/api/src/config/configuration';
import { LoggerModule } from '../apps/api/src/infrastructure/logger/logger.module';
import { ROUTING_KEYS } from '../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import { RabbitMQModule } from '../apps/api/src/infrastructure/rabbitmq/rabbitmq.module';
import { RabbitMQService } from '../apps/api/src/infrastructure/rabbitmq/rabbitmq.service';
import type { BetSettledEvent } from '../apps/api/src/modules/events/interfaces/bet-event.interface';
import {
  BetEventProducer,
  EVENT_FORMATS,
  type EventFormat,
  type PublishResult,
} from '../apps/api/src/modules/events/producers/bet-event.producer';

const CONNECTION_TIMEOUT_MS = 10_000;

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
  providers: [BetEventProducer],
})
class PublishSettledModule {}

const { values } = parseCliArgs({
  options: {
    'event-id': { type: 'string' },
    bet: { type: 'string' },
    player: { type: 'string' },
    currency: { type: 'string', default: 'USD' },
    stake: { type: 'string', default: '50.00' },
    win: { type: 'string', default: '70.50' },
    version: { type: 'string' },
    'schema-version': { type: 'string' },
    'occurred-at': { type: 'string' },
    'settled-at': { type: 'string' },
    'correlation-id': { type: 'string' },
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
  const betVersion =
    values.version === undefined ? undefined : parseIntegerOption('version', values.version, 1);

  if (values.payload !== undefined) {
    const payload = parseJsonOption('payload', values.payload);
    const results: PublishResult[] = [];
    for (let attempt = 0; attempt < repeat; attempt += 1) {
      results.push(
        await producer.publishRaw(ROUTING_KEYS.settled, payload, {
          eventId: values['event-id'],
          correlationId: values['correlation-id'],
          betVersionHeader: betVersion,
        }),
      );
    }
    print({ routingKey: ROUTING_KEYS.settled, payload, results });
    assertAccepted(results);
    return;
  }

  if (values.player === undefined) {
    throw new Error('--player is required: a registered PLAYER id (see the npm run seed output)');
  }
  const count = parseIntegerOption('count', values.count, 1);
  const published: unknown[] = [];
  const results: PublishResult[] = [];
  for (let index = 0; index < count; index += 1) {
    const event = BetEventProducer.settled({
      eventId: count === 1 ? values['event-id'] : undefined,
      betId: count === 1 ? values.bet : undefined,
      playerId: values.player,
      currency: values.currency,
      stake: values.stake,
      winAmount: values.win,
      betVersion,
      schemaVersion:
        values['schema-version'] === undefined
          ? undefined
          : parseIntegerOption('schema-version', values['schema-version'], 1),
      occurredAt: values['occurred-at'],
      settledAt: values['settled-at'],
    });
    for (let attempt = 0; attempt < repeat; attempt += 1) {
      results.push(
        await producer.publish(event, { format, correlationId: values['correlation-id'] }),
      );
    }
    published.push(describePublished(event, format));
  }
  print({ events: published.length === 1 ? published[0] : published, results });
  assertAccepted(results);
});

/** Исходный формат: payload без полей расширения, messageId и заголовок x-bet-version. */
function describePublished(event: BetSettledEvent, format: EventFormat): unknown {
  return format === 'original'
    ? {
        messageId: event.eventId,
        betVersionHeader: event.betVersion,
        payload: BetEventProducer.original(event),
      }
    : event;
}

/** Брокер не принял хотя бы одно событие — ошибка команды (код выхода 1). */
function assertAccepted(results: readonly PublishResult[]): void {
  const failed = results.filter((result) => result.status !== 'PUBLISH_ACCEPTED');
  if (failed.length > 0) {
    throw new Error(
      `${failed.length} of ${results.length} publications were not accepted: ` +
        failed.map((result) => `${result.eventId} ${result.status}`).join(', '),
    );
  }
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
