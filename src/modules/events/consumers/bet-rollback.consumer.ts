import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { appConfig } from '../../../config/configuration';
import { MetricsService } from '../../../infrastructure/metrics/metrics.service';
import { QUEUES, ROUTING_KEYS } from '../../../infrastructure/rabbitmq/rabbitmq.constants';
import { RabbitMQService } from '../../../infrastructure/rabbitmq/rabbitmq.service';
import { BetRollbackEventDto } from '../dto/bet-rollback-event.dto';
import { BetRollbackHandler } from '../handlers/bet-rollback.handler';
import type { BetRollbackEvent } from '../interfaces/bet-event.interface';
import { ConsumptionGuard } from '../consumption-guard.service';
import { BetEventConsumer } from './bet-event.consumer';

/** Consumer очереди `bet.rollback.queue`. */
@Injectable()
export class BetRollbackConsumer extends BetEventConsumer<BetRollbackEvent> {
  protected readonly queue = QUEUES.rollback;
  protected readonly routingKey = ROUTING_KEYS.rollback;
  protected readonly eventType = 'bet.rollback' as const;
  protected readonly dto = BetRollbackEventDto;
  protected readonly successMessage = 'Bet rollback processed';

  constructor(
    rabbitmq: RabbitMQService,
    metrics: MetricsService,
    @Inject(appConfig.KEY) config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(BetRollbackConsumer.name) logger: PinoLogger,
    handler: BetRollbackHandler,
    guard: ConsumptionGuard,
  ) {
    super(rabbitmq, metrics, config, logger, handler, guard);
  }
}
