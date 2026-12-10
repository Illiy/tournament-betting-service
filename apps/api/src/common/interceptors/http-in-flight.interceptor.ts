import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Observable } from 'rxjs';

import { MetricsService } from '../../infrastructure/metrics/metrics.service';

/** Число одновременно обрабатываемых HTTP-запросов (§22.4). */
@Injectable()
export class HttpInFlightInterceptor implements NestInterceptor {
  constructor(private readonly metrics: MetricsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }
    const response = context.switchToHttp().getResponse<Response>();
    this.metrics.httpRequestsInFlight.inc();
    let done = false;
    const finish = (): void => {
      if (!done) {
        done = true;
        this.metrics.httpRequestsInFlight.dec();
      }
    };
    response.once('finish', finish);
    response.once('close', finish);
    return next.handle();
  }
}
