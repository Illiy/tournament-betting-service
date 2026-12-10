import { backoffWithJitter } from '../../../apps/api/src/common/utils/sleep.util';

/** Задержка перед повтором транзакции: экспоненциальный рост с полным jitter (§9.3). */
describe('backoffWithJitter', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    [1, 20],
    [2, 40],
    [3, 80],
    // Потолок 500 мс начинает действовать с шестого повтора: 20 × 2^5 = 640.
    [5, 320],
    [6, 500],
    [10, 500],
  ])('attempt %i waits less than %i ms', (attempt, ceiling) => {
    jest.spyOn(Math, 'random').mockReturnValue(0.999999);
    expect(backoffWithJitter(attempt, 20, 500)).toBe(ceiling - 1);
  });

  it('can be zero (full jitter)', () => {
    jest.spyOn(Math, 'random').mockReturnValue(0);
    expect(backoffWithJitter(3, 20, 500)).toBe(0);
  });
});
