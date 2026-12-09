import { types } from 'node:util';

/**
 * Убирает учётные данные из строк вида `scheme://user:password@host`.
 * Сообщения ошибок драйверов могут содержать строку подключения,
 * а в логи и метрики секреты попадать не должны (§13, §22.10).
 */
export function redactCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1[REDACTED]@');
}

export interface ErrorLogFields {
  errorName: string;
  errorMessage: string;
}

/** Безопасное описание ошибки для лога: имя и сообщение без секретов, без payload. */
export function describeError(error: unknown): ErrorLogFields {
  // isNativeError распознаёт и ошибки из другого контекста (realm): под Jest ошибки ядра
  // Node создаются вне песочницы теста, и instanceof Error для них ложно.
  if (error instanceof Error || types.isNativeError(error)) {
    return { errorName: error.name, errorMessage: redactCredentials(error.message) };
  }
  return { errorName: 'NonError', errorMessage: redactCredentials(String(error)) };
}
