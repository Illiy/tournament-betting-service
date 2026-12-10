import { ApiException } from '../../../apps/api/src/common/filters/api-exception';
import { PlayerIdHeaderPipe } from '../../../apps/api/src/common/pipes/player-id-header.pipe';

/**
 * §10.1, §23.10: X-Player-Id — не identity. Пайп проверяет только формат; обязательность и
 * совпадение с JWT sub решает контроллер.
 */
describe('PlayerIdHeaderPipe', () => {
  const pipe = new PlayerIdHeaderPipe();

  it.each(['550e8400-e29b-41d4-a716-446655440000', '01890a5d-ac96-774b-bcce-b302099a8057'])(
    'accepts %s',
    (value) => {
      expect(pipe.transform(value)).toBe(value);
    },
  );

  // UUID сравниваются как текст: тот же игрок в верхнем регистре — тот же игрок.
  it('normalizes an uppercase UUID to lowercase', () => {
    expect(pipe.transform('550E8400-E29B-41D4-A716-446655440000')).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    );
  });

  it.each([undefined, ''])('treats a missing header (%p) as absent', (value) => {
    expect(pipe.transform(value)).toBeUndefined();
  });

  it.each([
    'player-1',
    '550e8400-e29b-41d4-a716-44665544000',
    '550e8400e29b41d4a716446655440000x',
    ' 550e8400-e29b-41d4-a716-446655440000',
    ['550e8400-e29b-41d4-a716-446655440000', '550e8400-e29b-41d4-a716-446655440001'],
    42,
    // Nil и Max UUID (RFC 9562) — не идентификаторы игроков.
    '00000000-0000-0000-0000-000000000000',
    'ffffffff-ffff-ffff-ffff-ffffffffffff',
  ])('rejects %p with 400 VALIDATION_ERROR', (value) => {
    let thrown: unknown;
    try {
      pipe.transform(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ApiException);
    const exception = thrown as ApiException;
    expect(exception.getStatus()).toBe(400);
    expect(exception.code).toBe('VALIDATION_ERROR');
    expect(exception.message).toBe('X-Player-Id header must be a UUID');
    expect(exception.details).toEqual([{ field: 'X-Player-Id', reason: 'INVALID_UUID' }]);
  });
});
