import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { appConfig } from '../../../config/configuration';
import { UnsupportedCurrencyError } from '../../../common/exceptions/event-processing.exceptions';
import { MetricsService } from '../../../infrastructure/metrics/metrics.service';
import { QUEUES, ROUTING_KEYS } from '../../../infrastructure/rabbitmq/rabbitmq.constants';
import { RabbitMQService } from '../../../infrastructure/rabbitmq/rabbitmq.service';
import { CurrencyConverterService } from '../../scoring/currency-converter.service';
import { BetSettledEventDto } from '../dto/bet-settled-event.dto';
import { BetSettledHandler } from '../handlers/bet-settled.handler';
import type { BetSettledEvent } from '../interfaces/bet-event.interface';
import { ConsumptionGuard } from '../consumption-guard.service';
import { BetEventConsumer } from './bet-event.consumer';

/** Consumer очереди `bet.settled.queue`. */
@Injectable()
export class BetSettledConsumer extends BetEventConsumer<BetSettledEvent> {
  protected readonly queue = QUEUES.settled;
  protected readonly routingKey = ROUTING_KEYS.settled;
  protected readonly eventType = 'bet.settled' as const;
  protected readonly dto = BetSettledEventDto;
  protected readonly successMessage = 'Bet settlement processed';

  constructor(
    rabbitmq: RabbitMQService,
    metrics: MetricsService,
    @Inject(appConfig.KEY) config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(BetSettledConsumer.name) logger: PinoLogger,
    handler: BetSettledHandler,
    guard: ConsumptionGuard,
    private readonly currencyConverter: CurrencyConverterService,
  ) {
    super(rabbitmq, metrics, config, logger, handler, guard);
  }

  /** Валюта должна быть в конфигурации курсов (§5.3, §7.2). */
  protected override validateSemantics(event: BetSettledEvent): void {
    if (!this.currencyConverter.isSupported(event.currency)) {
      throw new UnsupportedCurrencyError(event.currency);
    }
  }
}
