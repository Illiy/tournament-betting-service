import { BadRequestException, Injectable, type PipeTransform } from '@nestjs/common';

import { isAnyUuid } from '../decorators/validation.decorators';

export const PLAYER_ID_HEADER = 'X-Player-Id';

/** Заголовок X-Player-Id обязателен и должен быть UUID (§10.1); регистр приводится к нижнему. */
@Injectable()
export class PlayerIdHeaderPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (value === undefined || value === '') {
      throw new BadRequestException(`${PLAYER_ID_HEADER} header is required`);
    }
    if (Array.isArray(value) || !isAnyUuid(value)) {
      throw new BadRequestException(`${PLAYER_ID_HEADER} header must be a UUID`);
    }
    return value.toLowerCase();
  }
}
