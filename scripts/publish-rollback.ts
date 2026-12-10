/**
 * Публикация тестового события `bet.rollback` в RabbitMQ (exchange `bet.events`, §29.2).
 *
 *   npm run publish:rollback -- --bet <betId> --player <playerId>
 *   npm run publish:rollback -- --bet <betId> --player <playerId> --repeat 2   # повторная доставка
 *   npm run publish:rollback -- --bet <betId> --player <playerId> --format original  # исходный формат
 *   npm run publish:rollback -- --payload '{"eventType":"bet.rollback"}'       # некорректное событие → DLQ
 *
 * betId и playerId берутся из вывода publish:settled. По умолчанию betVersion = 2: rollback
 * следует за settlement (betVersion 1) — применяется только версия current + 1 (§27.5).
 * Rollback, опубликованный раньше settlement, ждёт его в retry-очередях (BET_NOT_FOUND).
 * --format original публикует только betId и playerId: eventId передаётся в AMQP messageId,
 * betVersion — в заголовке x-bet-version.
 * В контейнере — сервис cli со своим пользователем RabbitMQ (`--no-deps`, если стек уже поднят):
 *   docker compose run --rm cli apps/api/dist/scripts/publish-rollback.js [опции]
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
import {
  BetEventProducer,
  EVENT_FORMATS,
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
class PublishRollbackModule {}

const { values } = parseCliArgs({
  options: {
    'event-id': { type: 'string' },
    bet: { type: 'string' },
    player: { type: 'string' },
    version: { type: 'string' },
    'schema-version': { type: 'string' },
    'occurred-at': { type: 'string' },
    'correlation-id': { type: 'string' },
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
  const betVersion =
    values.version === undefined ? undefined : parseIntegerOption('version', values.version, 1);

  const results: PublishResult[] = [];
  if (values.payload !== undefined) {
    const payload = parseJsonOption('payload', values.payload);
    for (let attempt = 0; attempt < repeat; attempt += 1) {
      results.push(
        await producer.publishRaw(ROUTING_KEYS.rollback, payload, {
          eventId: values['event-id'],
          correlationId: values['correlation-id'],
          betVersionHeader: betVersion,
        }),
      );
    }
    print({ routingKey: ROUTING_KEYS.rollback, payload, results });
    assertAccepted(results);
    return;
  }

  if (values.bet === undefined || values.player === undefined) {
    throw new Error('--bet and --player are required (take them from the publish:settled output)');
  }
  const event = BetEventProducer.rollback({
    eventId: values['event-id'],
    betId: values.bet,
    playerId: values.player,
    betVersion,
    schemaVersion:
      values['schema-version'] === undefined
        ? undefined
        : parseIntegerOption('schema-version', values['schema-version'], 1),
    occurredAt: values['occurred-at'],
  });
  for (let attempt = 0; attempt < repeat; attempt += 1) {
    results.push(
      await producer.publish(event, { format, correlationId: values['correlation-id'] }),
    );
  }
  // Исходный формат: payload без полей расширения, messageId и заголовок x-bet-version.
  print({
    event:
      format === 'original'
        ? {
            messageId: event.eventId,
            betVersionHeader: event.betVersion,
            payload: BetEventProducer.original(event),
          }
        : event,
    results,
  });
  assertAccepted(results);
});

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
