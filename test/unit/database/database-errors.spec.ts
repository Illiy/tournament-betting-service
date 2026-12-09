import {
  classifyDatabaseError,
  isRetryableTransactionError,
  sqlStateOf,
} from '../../../src/infrastructure/database/database-errors';
import { Prisma } from '../../../src/infrastructure/database/generated/prisma/client';

/** Ошибка драйвера в том виде, в каком её возвращает Prisma 7 с @prisma/adapter-pg. */
function adapterError(cause: Record<string, unknown>, code = 'P2010'): Error {
  return new Prisma.PrismaClientKnownRequestError('Raw query failed', {
    code,
    clientVersion: '7.10.1',
    meta: { driverAdapterError: { name: 'DriverAdapterError', cause } },
  });
}

/** §8.4, §9.3: какие ошибки PostgreSQL повторяются, а какие — нет. */
describe('database error classification', () => {
  it.each([
    // Формы ошибок записаны с реального PostgreSQL через Prisma и adapter-pg.
    [
      'a deadlock',
      adapterError({
        originalCode: '40P01',
        originalMessage: 'deadlock detected',
        kind: 'TransactionWriteConflict',
      }),
      '40P01',
      'transaction-conflict',
    ],
    [
      'a serialization failure',
      adapterError({ originalCode: '40001', kind: 'postgres', code: '40001' }),
      '40001',
      'transaction-conflict',
    ],
    [
      'a unique violation',
      adapterError({
        originalCode: '23505',
        kind: 'UniqueConstraintViolation',
        constraint: { index: 'processed_events_pkey' },
      }),
      '23505',
      'constraint',
    ],
    [
      'a check violation',
      adapterError({ originalCode: '23514', kind: 'postgres', code: '23514' }),
      '23514',
      'constraint',
    ],
    [
      'division by zero',
      adapterError({ originalCode: '22012', kind: 'postgres', code: '22012' }),
      '22012',
      'constraint',
    ],
    [
      'a lost connection',
      adapterError({ originalCode: '08006', kind: 'postgres', code: '08006' }),
      '08006',
      'unavailable',
    ],
    [
      'too many connections',
      adapterError({ originalCode: '53300', kind: 'postgres', code: '53300' }),
      '53300',
      'unavailable',
    ],
    [
      'an admin shutdown',
      adapterError({ originalCode: '57P01', kind: 'postgres', code: '57P01' }),
      '57P01',
      'unavailable',
    ],
    [
      'an unreachable database',
      adapterError({ kind: 'DatabaseNotReachable' }, 'P1001'),
      undefined,
      'unavailable',
    ],
    ['a transaction timeout', adapterError({}, 'P2028'), undefined, 'unavailable'],
    ['a pool timeout', adapterError({}, 'P2024'), undefined, 'unavailable'],
    [
      'a write conflict without SQLSTATE',
      adapterError({}, 'P2034'),
      undefined,
      'transaction-conflict',
    ],
    [
      'a syntax error',
      adapterError({ originalCode: '42601', kind: 'postgres', code: '42601' }),
      '42601',
      'other',
    ],
  ])('%s', (_case, error, sqlState, kind) => {
    expect(sqlStateOf(error)).toBe(sqlState);
    expect(classifyDatabaseError(error)).toBe(kind);
    expect(isRetryableTransactionError(error)).toBe(kind === 'transaction-conflict');
  });

  it('treats a client that cannot connect as unavailable', () => {
    const error = new Prisma.PrismaClientInitializationError(
      "Can't reach database server",
      '7.10.1',
    );
    expect(classifyDatabaseError(error)).toBe('unavailable');
  });

  it.each([
    [{ code: '40P01' }, 'transaction-conflict'],
    [{ code: 'ECONNREFUSED' }, 'other'],
    [{ code: '08001' }, 'unavailable'],
    [{ code: '23503' }, 'constraint'],
  ])('reads the SQLSTATE of a node-postgres error %j', (fields, kind) => {
    expect(classifyDatabaseError(Object.assign(new Error('pg'), fields))).toBe(kind);
  });

  it.each([new Error('boom'), 'text', null, undefined, { code: 42 }])(
    'does not guess on %p',
    (error) => {
      expect(sqlStateOf(error)).toBeUndefined();
      expect(classifyDatabaseError(error)).toBe('other');
    },
  );
});
