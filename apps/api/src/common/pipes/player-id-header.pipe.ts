import { Injectable, type PipeTransform } from '@nestjs/common';

import { isAnyUuid } from '../decorators/validation.decorators';
import { ApiErrorReason, validationException } from '../filters/api-exception';

export const PLAYER_ID_HEADER = 'X-Player-Id';

/**
 * Заголовок X-Player-Id (§10.1, §23.10). Он не является источником identity: игрок берётся из
 * JWT `sub`, а заголовок лишь сверяется с ним. Пайп проверяет только формат: отсутствующий
 * или пустой заголовок — undefined (обязательность решает контроллер по конфигурации),
 * не-UUID или повторённый заголовок — 400 VALIDATION_ERROR. Регистр приводится к нижнему.
 */
@Injectable()
export class PlayerIdHeaderPipe implements PipeTransform<unknown, string | undefined> {
  transform(value: unknown): string | undefined {
    if (value === undefined || value === '') {
      return undefined;
    }
    if (Array.isArray(value) || !isAnyUuid(value)) {
      throw validationException(
        [{ field: PLAYER_ID_HEADER, reason: ApiErrorReason.INVALID_UUID }],
        `${PLAYER_ID_HEADER} header must be a UUID`,
      );
    }
    return value.toLowerCase();
  }
}
