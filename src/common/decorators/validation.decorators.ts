import { Transform } from 'class-transformer';
import { isISO8601, isUUID, ValidateBy, type ValidationOptions } from 'class-validator';

import { MONEY_AMOUNT_PATTERN } from '../utils/decimal.util';

/** Дата и время по ISO 8601 с обязательными временем и часовым поясом. */
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

export function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ISO_TIMESTAMP_PATTERN.test(value) &&
    isISO8601(value, { strict: true, strictSeparator: true })
  );
}

export function isMoneyAmount(value: unknown): value is string {
  return typeof value === 'string' && MONEY_AMOUNT_PATTERN.test(value);
}

/** Любая RFC 9562 версия UUID: в задании версия не зафиксирована. */
export function isAnyUuid(value: unknown): value is string {
  return typeof value === 'string' && isUUID(value, 'all');
}

/** Строка ISO 8601 вида `2026-12-10T10:00:00.000Z`: время и часовой пояс обязательны. */
export function IsIsoTimestamp(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isIsoTimestamp',
      validator: {
        validate: (value: unknown) => isIsoTimestamp(value),
        defaultMessage: (args) =>
          `${args?.property ?? 'value'} must be an ISO 8601 timestamp with time zone, e.g. 2026-12-10T10:00:00.000Z`,
      },
    },
    options,
  );
}

/**
 * Неотрицательная десятичная строка, помещающаяся в NUMERIC(20,8).
 * Числа JSON не принимаются: денежные значения передаются строками (§2.4).
 */
export function IsMoneyAmount(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isMoneyAmount',
      validator: {
        validate: (value: unknown) => isMoneyAmount(value),
        defaultMessage: (args) =>
          `${args?.property ?? 'value'} must be a non-negative decimal string with at most 12 integer and 8 fraction digits`,
      },
    },
    options,
  );
}

/** Строго положительная десятичная строка (для stake, §5.3). */
export function IsPositiveMoneyAmount(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isPositiveMoneyAmount',
      validator: {
        validate: (value: unknown) => isMoneyAmount(value) && /[1-9]/.test(value),
        defaultMessage: (args) => `${args?.property ?? 'value'} must be a positive decimal string`,
      },
    },
    options,
  );
}

/**
 * UUID приводится к нижнему регистру до проверки. PostgreSQL отдаёт uuid в нижнем регистре,
 * а переходы состояния ставки сравнивают идентификаторы как строки: без нормализации
 * rollback с `playerId` в верхнем регистре не совпал бы с собственной ставкой.
 */
export function NormalizeUuid(): PropertyDecorator {
  return Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  );
}

/** UUID любой версии. */
export function IsAnyUuid(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isAnyUuid',
      validator: {
        validate: (value: unknown) => isAnyUuid(value),
        defaultMessage: (args) => `${args?.property ?? 'value'} must be a UUID`,
      },
    },
    options,
  );
}
