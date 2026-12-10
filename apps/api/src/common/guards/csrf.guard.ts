import {
  type CanActivate,
  type ExecutionContext,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { appConfig } from '../../config/configuration';
import { ApiErrorCode, ApiException } from '../filters/api-exception';
import type { AuthenticatedRequest } from './authenticated-user';

/** Заголовок защиты cookie-endpoint-ов: простая форма или <img> не может его поставить. */
export const CSRF_HEADER = 'X-CSRF-Protection';
const CSRF_HEADER_VALUE = '1';

/**
 * CSRF-защита endpoint-ов, которые аутентифицирует cookie (refresh, logout; §23.8):
 * обязателен заголовок `X-CSRF-Protection: 1` (кросс-доменный запрос с ним требует CORS
 * preflight, а preflight пропускает только allowlist), и если браузер прислал Origin — он
 * должен быть в config.http.corsOrigins. Иначе 403 CSRF_REJECTED.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(@Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const marker = request.headers[CSRF_HEADER.toLowerCase()];
    if (marker !== CSRF_HEADER_VALUE || !originAllowed(request, this.config.http.corsOrigins)) {
      throw csrfRejected();
    }
    return true;
  }
}

/**
 * Проверка Origin на регистрации и входе (§23.8, §31.3). Они не аутентифицированы cookie, но
 * ставят refresh cookie: чужой сайт мог бы «войти» браузер жертвы под учётной записью
 * злоумышленника (login CSRF). Origin не из config.http.corsOrigins — 403 CSRF_REJECTED;
 * запрос без Origin (curl, сервер) — не браузерный и проходит.
 *
 * Заголовок X-CSRF-Protection здесь не нужен: тело принимается только в JSON (requireJsonBody),
 * а JSON-запрос с чужого сайта браузер не отправит без preflight, который пропускает только
 * allowlist. Проверка Origin — второй, независимый от CORS рубеж (DEC-072).
 */
@Injectable()
export class TrustedOriginGuard implements CanActivate {
  constructor(@Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!originAllowed(request, this.config.http.corsOrigins)) {
      throw csrfRejected();
    }
    return true;
  }
}

/** Origin браузера — из allowlist; без Origin запрос не браузерный (`null` — браузерный). */
function originAllowed(request: AuthenticatedRequest, corsOrigins: readonly string[]): boolean {
  const origin = request.headers.origin;
  return origin === undefined || corsOrigins.includes(origin);
}

function csrfRejected(): ApiException {
  return new ApiException(
    HttpStatus.FORBIDDEN,
    ApiErrorCode.CSRF_REJECTED,
    'Request rejected by CSRF protection',
  );
}
