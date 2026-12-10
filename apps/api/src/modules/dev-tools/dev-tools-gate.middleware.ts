import { HttpStatus, Inject, Injectable, type NestMiddleware } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';

import { ApiErrorCode, ApiException } from '../../common/filters/api-exception';
import { appConfig } from '../../config/configuration';

/**
 * Выключенные dev-tools (DEV_TOOLS_ENABLED=false, по умолчанию в production) неотличимы от
 * несуществующего маршрута: 404 до проверки JWT и ролей, без подсказки, что endpoint есть.
 */
@Injectable()
export class DevToolsGateMiddleware implements NestMiddleware {
  constructor(@Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>) {}

  use(request: Request, _response: Response, next: NextFunction): void {
    if (!this.config.devTools.enabled) {
      throw new ApiException(
        HttpStatus.NOT_FOUND,
        ApiErrorCode.NOT_FOUND,
        `Cannot ${request.method} ${request.path}`,
      );
    }
    next();
  }
}
