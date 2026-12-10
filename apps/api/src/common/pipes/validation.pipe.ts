import { ValidationPipe } from '@nestjs/common';
import type { ValidationError } from 'class-validator';

import { type ApiErrorDetail, ApiErrorReason, validationException } from '../filters/api-exception';

/**
 * Коды причин, которые не выводятся из имени ограничения class-validator напрямую.
 * Остальные имена переводятся в UPPER_SNAKE: isEmail → IS_EMAIL, minLength → MIN_LENGTH.
 */
const REASON_OVERRIDES: Readonly<Record<string, string>> = {
  whitelistValidation: ApiErrorReason.UNKNOWN_FIELD,
  isAnyUuid: ApiErrorReason.INVALID_UUID,
  isUuid: ApiErrorReason.INVALID_UUID,
  isDefined: ApiErrorReason.REQUIRED,
  isNotEmpty: ApiErrorReason.REQUIRED,
  unknownValue: 'INVALID_BODY',
};

/** Стабильный код причины для имени ограничения class-validator. */
export function reasonOf(constraint: string): string {
  return (
    REASON_OVERRIDES[constraint] ??
    constraint
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .toUpperCase()
  );
}

/**
 * Плоский список нарушений `{ field, reason }` из дерева ValidationError.
 * Значения полей не копируются: в ответ и в логи не попадают пароли и другие данные (§23.13).
 */
export function validationDetails(
  errors: readonly ValidationError[],
  parent = '',
): ApiErrorDetail[] {
  const details: ApiErrorDetail[] = [];
  for (const error of errors) {
    const property = typeof error.property === 'string' ? error.property : '';
    const field = parent && property ? `${parent}.${property}` : parent || property || 'body';
    for (const constraint of Object.keys(error.constraints ?? {})) {
      details.push({ field, reason: reasonOf(constraint) });
    }
    if (error.children && error.children.length > 0) {
      details.push(...validationDetails(error.children, field === 'body' ? '' : field));
    }
  }
  return details;
}

/**
 * Глобальный ValidationPipe (§26.1): неизвестные поля отклоняются, неявного приведения типов
 * нет (денежные строки не превращаются в числа), `transform` применяет только явные
 * @Transform DTO (например, нормализацию email). Ошибка — 400 VALIDATION_ERROR с details.
 */
export function createValidationPipe(): ValidationPipe {
  return new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    forbidUnknownValues: true,
    transform: true,
    transformOptions: { enableImplicitConversion: false },
    validationError: { target: false, value: false },
    exceptionFactory: (errors: ValidationError[]) => validationException(validationDetails(errors)),
  });
}
