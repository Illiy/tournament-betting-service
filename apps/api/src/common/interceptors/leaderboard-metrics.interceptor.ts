import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Observable } from 'rxjs';

import { MetricsService } from '../../infrastructure/metrics/metrics.service';

/**
 * Метрики Leaderboard API (§22.3): число запросов, время ответа и ошибки по HTTP-статусу.
 * Статус читается по событию `finish`, поэтому учитываются и ответы фильтров исключений.
 */
@Injectable()
export class LeaderboardMetricsInterceptor implements NestInterceptor {
  constructor(private readonly metrics: MetricsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const response = context.switchToHttp().getResponse<Response>();
    const startedAt = process.hrtime.bigint();
    response.once('finish', () => {
      const statusCode = String(response.statusCode);
      const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      this.metrics.leaderboardRequests.inc({ status_code: statusCode });
      this.metrics.leaderboardRequestDuration.observe({ status_code: statusCode }, seconds);
      if (response.statusCode >= 400) {
        this.metrics.leaderboardRequestErrors.inc({ status_code: statusCode });
      }
    });
    return next.handle();
  }
}
