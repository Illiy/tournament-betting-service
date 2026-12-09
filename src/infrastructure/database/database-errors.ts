import { Prisma } from './generated/prisma/client';

/** SQLSTATE, при которых повторять нужно всю транзакцию целиком (§9.3, §21.6). */
const RETRYABLE_TRANSACTION_SQLSTATES = new Set([
  '40P01', // deadlock_detected
  '40001', // serialization_failure
]);

/** Виды ошибок драйвера, означающие недоступность PostgreSQL (временная ошибка, §8.4). */
const UNAVAILABLE_DRIVER_KINDS = new Set([
  'DatabaseNotReachable',
  'ConnectionClosed',
  'SocketTimeout',
  'TooManyConnections',
  'TlsConnectionError',
  'DatabaseDoesNotExist',
  'DatabaseAccessDenied',
  'AuthenticationFailed',
]);

/** Коды Prisma, относящиеся к соединению, пулу и таймаутам транзакции. */
// P2028 — интерактивная транзакция превысила таймаут (например, из-за ожидания блокировки).
const UNAVAILABLE_PRISMA_CODES = new Set([
  'P1000',
  'P1001',
  'P1002',
  'P1008',
  'P1011',
  'P1017',
  'P2024',
  'P2028',
]);

/** Ошибки данных и ограничений: повтор того же сообщения дал бы тот же результат. */
const CONSTRAINT_DRIVER_KINDS = new Set([
  'UniqueConstraintViolation',
  'NullConstraintViolation',
  'ForeignKeyConstraintViolation',
  'RestrictViolation',
  'ValueOutOfRange',
  'InvalidInputValue',
  'LengthMismatch',
]);

export type DatabaseErrorKind = 'transaction-conflict' | 'unavailable' | 'constraint' | 'other';

interface DriverAdapterCause {
  kind?: string;
  originalCode?: string;
  code?: string;
}

function driverCause(error: Prisma.PrismaClientKnownRequestError): DriverAdapterCause | undefined {
  const meta = error.meta as { driverAdapterError?: { cause?: DriverAdapterCause } } | undefined;
  return meta?.driverAdapterError?.cause;
}

/** SQLSTATE PostgreSQL из ошибки Prisma или node-postgres, если он есть. */
export function sqlStateOf(error: unknown): string | undefined {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const cause = driverCause(error);
    return cause?.originalCode ?? cause?.code;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return code;
    }
  }
  return undefined;
}

/** Классификация ошибок PostgreSQL/Prisma для политики retry/DLQ. */
export function classifyDatabaseError(error: unknown): DatabaseErrorKind {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    return 'unavailable';
  }

  const sqlState = sqlStateOf(error);
  if (sqlState && RETRYABLE_TRANSACTION_SQLSTATES.has(sqlState)) {
    return 'transaction-conflict';
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const kind = driverCause(error)?.kind;
    if (error.code === 'P2034' || kind === 'TransactionWriteConflict') {
      return 'transaction-conflict';
    }
    if (UNAVAILABLE_PRISMA_CODES.has(error.code) || (kind && UNAVAILABLE_DRIVER_KINDS.has(kind))) {
      return 'unavailable';
    }
    if (kind && CONSTRAINT_DRIVER_KINDS.has(kind)) {
      return 'constraint';
    }
  }

  if (sqlState) {
    // Класс 08 — connection exception, 53 — insufficient resources, 57 — operator intervention.
    if (/^(08|53|57)/.test(sqlState)) {
      return 'unavailable';
    }
    // Класс 22 — data exception, 23 — integrity constraint violation.
    if (/^(22|23)/.test(sqlState)) {
      return 'constraint';
    }
  }

  return 'other';
}

export function isRetryableTransactionError(error: unknown): boolean {
  return classifyDatabaseError(error) === 'transaction-conflict';
}
