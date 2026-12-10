import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { appConfig } from '../../config/configuration';
import { describeError } from '../../common/utils/sanitize.util';
import { EventDiagnosticsRepository } from './event-diagnostics.repository';

/** Очистка запускается раз в час: диагностика хранится часами, точность до часа достаточна. */
export const DIAGNOSTICS_PURGE_INTERVAL_MS = 60 * 60_000;

/**
 * Удаление диагностических записей старше EVENT_DIAGNOSTICS_RETENTION_HOURS (§24.5).
 * Работает только в Worker (EventsConsumerModule): у его роли БД есть DELETE на event_diagnostics.
 * Таймер не держит процесс (unref); сбой очистки только логируется.
 */
@Injectable()
export class EventDiagnosticsRetention implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly diagnostics: EventDiagnosticsRepository,
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(EventDiagnosticsRetention.name) private readonly logger: PinoLogger,
  ) {}

  onApplicationBootstrap(): void {
    void this.purge();
    this.timer = setInterval(() => void this.purge(), DIAGNOSTICS_PURGE_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async purge(): Promise<number> {
    const hours = this.config.worker.diagnosticsRetentionHours;
    try {
      const deleted = await this.diagnostics.purgeOlderThan(hours);
      if (deleted > 0) {
        this.logger.info({ deleted, retentionHours: hours }, 'Old event diagnostics deleted');
      }
      return deleted;
    } catch (error) {
      this.logger.warn({ ...describeError(error) }, 'Failed to delete old event diagnostics');
      return 0;
    }
  }
}
