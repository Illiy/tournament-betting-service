import { runInNewContext } from 'node:vm';

import { describeError, redactCredentials } from '../../../apps/api/src/common/utils/sanitize.util';

/** §13, §22.10: секреты из строк подключения не попадают в логи. */
describe('redactCredentials', () => {
  it.each([
    ['postgresql://bets:s3cr3t@db:5432/bets', 'postgresql://[REDACTED]@db:5432/bets'],
    ['amqp://guest:guest@rabbitmq:5672/%2F', 'amqp://[REDACTED]@rabbitmq:5672/%2F'],
    ['amqps://user@broker', 'amqps://[REDACTED]@broker'],
    ['postgres://u:p%40ss@h/db?schema=public', 'postgres://[REDACTED]@h/db?schema=public'],
    [
      'failed: postgresql://a:b@h1/db and amqp://c:d@h2',
      'failed: postgresql://[REDACTED]@h1/db and amqp://[REDACTED]@h2',
    ],
    ['postgresql://db:5432/bets', 'postgresql://db:5432/bets'],
    ['connect ECONNREFUSED 127.0.0.1:5432', 'connect ECONNREFUSED 127.0.0.1:5432'],
  ])('%s', (input, output) => {
    expect(redactCredentials(input)).toBe(output);
  });
});

describe('describeError', () => {
  it('keeps the name and a redacted message of an Error', () => {
    const error = new TypeError('cannot open amqp://guest:hunter2@rabbitmq:5672');
    expect(describeError(error)).toEqual({
      errorName: 'TypeError',
      errorMessage: 'cannot open amqp://[REDACTED]@rabbitmq:5672',
    });
  });

  it('describes an error created in another realm by its name and message', () => {
    const error: unknown = runInNewContext('new TypeError("bad option amqp://u:p@h")');
    expect(error instanceof Error).toBe(false);

    expect(describeError(error)).toEqual({
      errorName: 'TypeError',
      errorMessage: 'bad option amqp://[REDACTED]@h',
    });
  });

  it('describes a thrown non-Error value', () => {
    expect(describeError('postgresql://a:b@h/db')).toEqual({
      errorName: 'NonError',
      errorMessage: 'postgresql://[REDACTED]@h/db',
    });
  });

  it('does not expose fields of the error object', () => {
    const error = Object.assign(new Error('failed'), {
      password: 'secret',
      payload: { winAmount: '1' },
    });
    expect(describeError(error)).toEqual({ errorName: 'Error', errorMessage: 'failed' });
  });
});
