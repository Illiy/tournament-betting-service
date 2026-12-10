import type { ArgumentMetadata } from '@nestjs/common';

import { ApiException } from '../../../apps/api/src/common/filters/api-exception';
import { createValidationPipe, reasonOf } from '../../../apps/api/src/common/pipes/validation.pipe';
import { LoginDto, RegisterDto } from '../../../apps/api/src/modules/auth/dto/credentials.dto';

const body = (metatype: ArgumentMetadata['metatype']): ArgumentMetadata => ({
  type: 'body',
  metatype,
});

async function detailsOf(value: unknown, metatype: ArgumentMetadata['metatype']) {
  const error = await createValidationPipe()
    .transform(value, body(metatype))
    .then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  if (!(error instanceof ApiException)) {
    throw new Error('Expected a validation error');
  }
  expect(error.getStatus()).toBe(400);
  expect(error.code).toBe('VALIDATION_ERROR');
  return error.details;
}

/** §26.5: ошибки DTO — 400 VALIDATION_ERROR с details [{ field, reason }]. */
describe('validation pipe', () => {
  it('normalizes the email of a valid registration', async () => {
    const result = (await createValidationPipe().transform(
      { email: '  Player@Example.COM ', password: 'twelve chars!' },
      body(RegisterDto),
    )) as RegisterDto;

    expect(result).toBeInstanceOf(RegisterDto);
    expect(result.email).toBe('player@example.com');
  });

  it('rejects an attempt to set the role with UNKNOWN_FIELD', async () => {
    await expect(
      detailsOf({ email: 'a@example.com', password: 'twelve chars!', role: 'ADMIN' }, RegisterDto),
    ).resolves.toEqual([{ field: 'role', reason: 'UNKNOWN_FIELD' }]);
  });

  it('reports stable reasons and never echoes the values', async () => {
    const details = await detailsOf({ email: 'not-an-email', password: 'short' }, RegisterDto);

    expect(details).toEqual(
      expect.arrayContaining([
        { field: 'email', reason: 'IS_EMAIL' },
        { field: 'password', reason: 'MIN_LENGTH' },
      ]),
    );
    expect(JSON.stringify(details)).not.toContain('short');
  });

  it('rejects a password longer than 128 characters', async () => {
    await expect(
      detailsOf({ email: 'a@example.com', password: 'x'.repeat(129) }, RegisterDto),
    ).resolves.toEqual([{ field: 'password', reason: 'MAX_LENGTH' }]);
  });

  it('does not convert types implicitly', async () => {
    const details = await detailsOf({ email: 42, password: 123456789012 }, LoginDto);

    expect(details).toEqual(
      expect.arrayContaining([
        { field: 'email', reason: 'IS_STRING' },
        { field: 'password', reason: 'IS_STRING' },
      ]),
    );
  });

  it('maps constraint names to UPPER_SNAKE reasons', () => {
    expect(reasonOf('isEmail')).toBe('IS_EMAIL');
    expect(reasonOf('minLength')).toBe('MIN_LENGTH');
    expect(reasonOf('whitelistValidation')).toBe('UNKNOWN_FIELD');
    expect(reasonOf('isAnyUuid')).toBe('INVALID_UUID');
    expect(reasonOf('isNotEmpty')).toBe('REQUIRED');
  });
});
