import { type ArgumentMetadata, Injectable, type PipeTransform } from '@nestjs/common';

import { isAnyUuid } from '../decorators/validation.decorators';
import { ApiErrorReason, validationException } from '../filters/api-exception';

/** UUID из параметра пути (§26.4): строгая проверка, нижний регистр; иначе 400 VALIDATION_ERROR. */
@Injectable()
export class UuidParamPipe implements PipeTransform<unknown, string> {
  transform(value: unknown, metadata: ArgumentMetadata): string {
    if (!isAnyUuid(value)) {
      const field = metadata.data ?? 'id';
      throw validationException(
        [{ field, reason: ApiErrorReason.INVALID_UUID }],
        `${field} must be a UUID`,
      );
    }
    return value.toLowerCase();
  }
}
