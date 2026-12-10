import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { TransactionRunner } from '../../../infrastructure/database/transaction-runner.service';
import { MetricsService } from '../../../infrastructure/metrics/metrics.service';
import { BetsService, type SettlementResult } from '../../bets/bets.service';
import type { BetSettledEvent } from '../interfaces/bet-event.interface';
import type { BetEventHandler, HandlerResult } from '../interfaces/event-handler.interface';
import { inboxEntryOf, ProcessedEventsRepository } from '../processed-events.repository';

/**
 * Бизнес-обработчик `bet.settled` (§9.1, §21.3). Одна транзакция:
 * inbox → проверка игрока → ставка (PENDING, блокировка, betVersion = 1) → курс snapshot
 * на settledAt → SETTLED → CREDIT в ledger → player_scores.
 */
@Injectable()
export class BetSettledHandler implements BetEventHandler<BetSettledEvent> {
  constructor(
    private readonly transactions: TransactionRunner,
    private readonly processedEvents: ProcessedEventsRepository,
    private readonly bets: BetsService,
    private readonly metrics: MetricsService,
    @InjectPinoLogger(BetSettledHandler.name) private readonly logger: PinoLogger,
  ) {}

  async handle(event: BetSettledEvent): Promise<HandlerResult> {
    const result = await this.transactions.run<SettlementResult | null>(
      'bet.settled',
      async (tx) => {
        const claimed = await this.processedEvents.claim(tx, inboxEntryOf(event));
        if (!claimed) {
          return null; // Дубликат: бизнес-эффект уже зафиксирован.
        }
        return this.bets.settle(tx, event);
      },
    );

    if (!result) {
      return { outcome: 'duplicate' };
    }

    // Бизнес-метрика увеличивается только после успешного COMMIT (§22.3).
    this.metrics.settlementScore.inc(Number(result.scoreAwarded));
    this.logger.info(
      {
        exchangeRateUsd: result.exchangeRateUsd,
        rateConfigVersion: result.rateConfigVersion,
        scoreAwarded: result.scoreAwarded,
      },
      'Bet settlement committed',
    );
    return { outcome: 'processed' };
  }
}
