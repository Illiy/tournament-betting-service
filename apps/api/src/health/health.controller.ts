import { Controller, Get, HttpCode, HttpStatus, Res, VERSION_NEUTRAL } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';

import { HealthService, type ReadinessReport } from './health.service';

@ApiTags('Health')
@Controller({ path: 'health', version: VERSION_NEUTRAL })
export class HealthController {
  constructor(private readonly health: HealthService) {}

  /** Процесс жив и отвечает. Не зависит от внешних систем (§22.5). */
  @Get('live')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Liveness: процесс приложения работает' })
  @ApiOkResponse({ schema: { example: { status: 'ok' } } })
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /**
   * Готовность обслуживать работу (§22.5): PostgreSQL доступен, остановка не идёт; у Worker-а
   * ещё и RabbitMQ с активной подпиской. У API checks.rabbitmq справочный: сообщения API
   * не потребляет.
   */
  @Get('ready')
  @ApiOperation({
    summary: 'Readiness: PostgreSQL доступен, остановка не идёт',
    description:
      'У API checks.rabbitmq справочный (dev-tools не смогут публиковать), на статус не влияет: ' +
      'API сообщения не потребляет. У Worker-а RabbitMQ и подписка consumer обязательны.',
  })
  @ApiOkResponse({
    schema: {
      example: { status: 'ok', checks: { database: 'up', rabbitmq: 'down', shutdown: 'running' } },
    },
  })
  @ApiServiceUnavailableResponse({
    schema: {
      example: {
        status: 'error',
        checks: { database: 'down', rabbitmq: 'up', shutdown: 'running' },
      },
    },
  })
  async ready(@Res({ passthrough: true }) response: Response): Promise<ReadinessReport> {
    const report = await this.health.readiness();
    response.status(report.status === 'ok' ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return report;
  }
}
