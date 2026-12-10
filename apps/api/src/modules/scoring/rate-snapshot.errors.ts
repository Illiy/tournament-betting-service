import { ErrorCode } from '../../common/exceptions/error-codes';
import { EventProcessingError } from '../../common/exceptions/event-processing.exceptions';

/**
 * На момент settledAt нет snapshot курсов или в нём нет валюты ставки (§28.3).
 *
 * Курс не подбирается из другой версии и не берётся из конфигурации Worker: settlement
 * без исторического курса не рассчитывается. Ошибка постоянная — повтор дал бы тот же
 * результат: новая версия snapshot не может начать действовать раньше уже существующих,
 * а опубликованная версия не меняется. Событие уходит в DLQ и диагностический поток.
 */
export class RateSnapshotNotFoundError extends EventProcessingError {
  readonly category = 'permanent' as const;

  constructor(
    readonly currency: string,
    readonly settledAt: Date,
    /** Версия, действовавшая на settledAt, если она есть (тогда в ней нет валюты). */
    readonly rateConfigVersion: string | null,
  ) {
    super(
      ErrorCode.RATE_SNAPSHOT_NOT_FOUND,
      rateConfigVersion === null
        ? 'No currency rate snapshot is effective at settledAt'
        : `Currency rate snapshot effective at settledAt has no rate for "${currency}"`,
      { currency, settledAt: settledAt.toISOString(), rateConfigVersion },
    );
  }
}

/**
 * Набор курсов из конфигурации нельзя зарегистрировать как snapshot (§6.6, §28.2):
 * процесс не запускается, чтобы не рассчитывать ставки по противоречивой истории курсов.
 */
export class RateSnapshotConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateSnapshotConfigError';
  }
}
