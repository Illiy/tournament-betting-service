import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { TransactionRunner } from '../../../infrastructure/database/transaction-runner.service';
import { MetricsService } from '../../../infrastructure/metrics/metrics.service';
import { BetsService, type RollbackResult } from '../../bets/bets.service';
import type { BetRollbackEvent } from '../interfaces/bet-event.interface';
import type { BetEventHandler, HandlerResult } from '../interfaces/event-handler.interface';
import { eventFingerprint } from '../event-fingerprint';
import { ProcessedEventsRepository } from '../processed-events.repository';

/**
 * Бизнес-обработчик `bet.rollback` (§9.2, §21.4). Одна транзакция:
 * inbox → блокировка ставки → DEBIT в ledger → player_scores → ROLLED_BACK.
 */
@Injectable()
export class BetRollbackHandler implements BetEventHandler<BetRollbackEvent> {
  constructor(
    private readonly transactions: TransactionRunner,
    private readonly processedEvents: ProcessedEventsRepository,
    private readonly bets: BetsService,
    private readonly metrics: MetricsService,
    @InjectPinoLogger(BetRollbackHandler.name) private readonly logger: PinoLogger,
  ) {}

  async handle(event: BetRollbackEvent): Promise<HandlerResult> {
    const result = await this.transactions.run<RollbackResult | null>(
      'bet.rollback',
      async (tx) => {
        const claimed = await this.processedEvents.claim(tx, {
          eventId: event.eventId,
          eventType: 'bet.rollback',
          fingerprint: eventFingerprint(event),
        });
        if (!claimed) {
          return null;
        }
        return this.bets.rollback(tx, event);
      },
    );

    if (!result) {
      return { outcome: 'duplicate' };
    }

    this.metrics.rollbackScore.inc(Number(result.scoreDebited));
    this.logger.info({ scoreDebited: result.scoreDebited }, 'Bet rollback committed');
    return { outcome: 'processed' };
  }
}
