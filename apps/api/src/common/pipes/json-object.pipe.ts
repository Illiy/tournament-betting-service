import { Injectable, type PipeTransform } from '@nestjs/common';

import { ApiErrorReason, validationException } from '../filters/api-exception';

/**
 * Тело запроса — JSON-объект с произвольными полями (например, payload тестового события
 * dev-tools: его проверяет Worker, а не API). Массив, строка, число и null отклоняются.
 */
@Injectable()
export class JsonObjectPipe implements PipeTransform<unknown, Record<string, unknown>> {
  transform(value: unknown): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw validationException(
        [{ field: 'body', reason: ApiErrorReason.MUST_BE_OBJECT }],
        'Request body must be a JSON object',
      );
    }
    return value as Record<string, unknown>;
  }
}
