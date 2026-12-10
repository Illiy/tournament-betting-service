import { Prisma } from './generated/prisma/client';

/** SQLSTATE, при которых повторять нужно всю транзакцию целиком (§9.3, §21.6). */
const RETRYABLE_TRANSACTION_SQLSTATES = new Set([
  '40P01', // deadlock_detected
  '40001', // serialization_failure
]);

/**
 * SQLSTATE таймаутов, которые задаёт сам сервис (DEC-036): база доступна, но запрос
 * слишком долго ждал блокировку или выполнялся. Повтор — ограниченный.
 */
const TIMEOUT_SQLSTATES = new Set([
  '55P03', // lock_not_available — сработал lock_timeout
  '57014', // query_canceled — сработал statement_timeout или запрос отменён
  '25P03', // idle_in_transaction_session_timeout — транзакция простаивала дольше лимита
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

/** Коды Prisma, относящиеся к соединению и пулу: соединение с базой не получено. */
const UNAVAILABLE_PRISMA_CODES = new Set(['P1000', 'P1001', 'P1002', 'P1011', 'P1017', 'P2024']);

/**
 * P2028 — ошибка API транзакций Prisma. «Unable to start a transaction» значит, что за maxWait
 * не удалось получить соединение; остальные варианты — истёкший таймаут самой транзакции.
 */
const TRANSACTION_API_ERROR = 'P2028';
const TRANSACTION_NOT_STARTED = /unable to start a transaction/i;

/** Операции движка Prisma превысили время ожидания. */
const OPERATIONS_TIMED_OUT = 'P1008';

/** Сетевые ошибки Node.js при подключении к PostgreSQL. */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
]);

/**
 * Ошибки node-postgres без кода: соединение из пула не получено за connectionTimeoutMillis
 * или соединение оборвалось посреди работы (сервер остановлен, сеть, idle-таймаут сервера).
 */
const CONNECTION_FAILURE_MESSAGES = [
  /^timeout exceeded when trying to connect$/i,
  /^connection terminated/i,
  /is not queryable$/i,
];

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

/**
 * - `transaction-conflict` — deadlock или serialization failure: повторить транзакцию;
 * - `unavailable` — PostgreSQL недоступен или соединение не получено: подождать базу;
 * - `timeout` — база доступна, но истёк lock/statement/idle-таймаут: ограниченный повтор;
 * - `constraint` — данные нарушают ограничение: повтор не поможет;
 * - `other` — всё остальное.
 */
export type DatabaseErrorKind =
  'transaction-conflict' | 'unavailable' | 'timeout' | 'constraint' | 'other';

interface DriverAdapterCause {
  kind?: string;
  originalCode?: string;
  code?: string;
}

function driverCause(error: Prisma.PrismaClientKnownRequestError): DriverAdapterCause | undefined {
  const meta = error.meta as { driverAdapterError?: { cause?: DriverAdapterCause } } | undefined;
  return meta?.driverAdapterError?.cause;
}

/** Код ошибки Node.js или node-postgres (`code`), если он строковый. */
function errorCodeField(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isNetworkError(error: unknown): boolean {
  const code = errorCodeField(error);
  return code !== undefined && NETWORK_ERROR_CODES.has(code);
}

/** SQLSTATE PostgreSQL из ошибки Prisma или node-postgres, если он есть. */
export function sqlStateOf(error: unknown): string | undefined {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const cause = driverCause(error);
    return cause?.originalCode ?? cause?.code;
  }
  const code = errorCodeField(error);
  // EPIPE тоже пять заглавных букв, но это сетевая ошибка Node.js, а не SQLSTATE.
  if (code !== undefined && /^[0-9A-Z]{5}$/.test(code) && !NETWORK_ERROR_CODES.has(code)) {
    return code;
  }
  return undefined;
}

/** Классификация ошибок PostgreSQL/Prisma для политики retry/DLQ и HTTP-ответа. */
export function classifyDatabaseError(error: unknown): DatabaseErrorKind {
  if (error instanceof Prisma.PrismaClientInitializationError || isNetworkError(error)) {
    return 'unavailable';
  }

  const sqlState = sqlStateOf(error);
  if (sqlState && RETRYABLE_TRANSACTION_SQLSTATES.has(sqlState)) {
    return 'transaction-conflict';
  }
  if (sqlState && TIMEOUT_SQLSTATES.has(sqlState)) {
    return 'timeout';
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const kind = driverCause(error)?.kind;
    if (error.code === 'P2034' || kind === 'TransactionWriteConflict') {
      return 'transaction-conflict';
    }
    if (error.code === TRANSACTION_API_ERROR) {
      return TRANSACTION_NOT_STARTED.test(error.message) ? 'unavailable' : 'timeout';
    }
    if (error.code === OPERATIONS_TIMED_OUT) {
      return 'timeout';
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

  if (
    error instanceof Error &&
    CONNECTION_FAILURE_MESSAGES.some((pattern) => pattern.test(error.message))
  ) {
    return 'unavailable';
  }

  return 'other';
}

export function isRetryableTransactionError(error: unknown): boolean {
  return classifyDatabaseError(error) === 'transaction-conflict';
}
