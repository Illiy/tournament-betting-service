import { ValidateBy, type ValidationOptions } from 'class-validator';

/**
 * Грамматика десятичной строки события (§26.2): необязательный минус, целая часть без ведущих
 * нулей, необязательная дробная часть. Экспонента (`1e-8`), пробелы и `+` не допускаются.
 * Знак, диапазон NUMERIC(20,8) и scale валюты проверяются отдельно.
 */
export const DECIMAL_STRING_PATTERN = /^-?(0|[1-9]\d*)(\.\d+)?$/;

/** Суммы ставки хранятся в NUMERIC(20,8): не больше 12 цифр целой части (§25.3). */
export const AMOUNT_MAX_INTEGER_DIGITS = 12;

/**
 * И не больше 8 дробных знаков: больше NUMERIC(20,8) округлил бы молча. Предел для валюты без
 * своего правила scale в текущей конфигурации (CURRENCY_SCALES тоже не допускает больше 8).
 */
export const AMOUNT_MAX_SCALE = 8;

export function isDecimalString(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL_STRING_PATTERN.test(value);
}

/** Число дробных знаков, как сумма записана (`70.50` → 2): избыточная точность не округляется. */
export function decimalScale(value: string): number {
  const point = value.indexOf('.');
  return point < 0 ? 0 : value.length - point - 1;
}

/** Строго больше нуля: без минуса и хотя бы одна ненулевая цифра. */
export function isPositiveDecimal(value: unknown): boolean {
  return isDecimalString(value) && !value.startsWith('-') && /[1-9]/.test(value);
}

/** Больше или равно нулю: без минуса (`-0` тоже отклоняется — знак не допускается). */
export function isNonNegativeDecimal(value: unknown): boolean {
  return isDecimalString(value) && !value.startsWith('-');
}

/** Целая часть помещается в NUMERIC(20,8). */
export function fitsAmountRange(value: unknown): boolean {
  if (!isDecimalString(value)) {
    return false;
  }
  const integerPart = value.replace(/^-/, '').split('.')[0] ?? '';
  return integerPart.length <= AMOUNT_MAX_INTEGER_DIGITS;
}

/** Строка десятичного числа; JSON number для денег не принимается (§2.4, §26.2). */
export function IsDecimalString(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isDecimalString',
      validator: {
        validate: (value: unknown) => isDecimalString(value),
        defaultMessage: (args) =>
          `${args?.property ?? 'value'} must be a decimal string such as "50.00", not a JSON number`,
      },
    },
    options,
  );
}

export function IsPositiveDecimal(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isPositiveDecimal',
      validator: {
        validate: (value: unknown) => !isDecimalString(value) || isPositiveDecimal(value),
        defaultMessage: (args) => `${args?.property ?? 'value'} must be greater than zero`,
      },
    },
    options,
  );
}

export function IsNonNegativeDecimal(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isNonNegativeDecimal',
      validator: {
        validate: (value: unknown) => !isDecimalString(value) || isNonNegativeDecimal(value),
        defaultMessage: (args) => `${args?.property ?? 'value'} must not be negative`,
      },
    },
    options,
  );
}

export function FitsAmountRange(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'fitsNumeric20_8',
      validator: {
        validate: (value: unknown) => !isDecimalString(value) || fitsAmountRange(value),
        defaultMessage: (args) =>
          `${args?.property ?? 'value'} must have at most ${AMOUNT_MAX_INTEGER_DIGITS} integer digits`,
      },
    },
    options,
  );
}
