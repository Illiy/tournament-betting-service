import { ErrorCode } from '../../../apps/api/src/common/exceptions/error-codes';
import type { TransactionClient } from '../../../apps/api/src/infrastructure/database/transaction-runner.service';
import { PlayerScoresRepository } from '../../../apps/api/src/modules/bets/player-scores.repository';

/** Транзакция-заглушка: `$executeRaw` возвращает заданное число затронутых строк. */
function transactionAffecting(rows: number): {
  tx: TransactionClient;
  values: () => unknown[];
} {
  const executeRaw = jest.fn((_sql: TemplateStringsArray, ..._values: unknown[]) =>
    Promise.resolve(rows),
  );
  return {
    tx: { $executeRaw: executeRaw } as unknown as TransactionClient,
    values: () => executeRaw.mock.calls[0]?.slice(1) ?? [],
  };
}

/**
 * Граница итогового счёта при CREDIT. Сам SQL проверяется на PostgreSQL
 * в test/integration/settlement.spec.ts; здесь — реакция на результат UPSERT.
 */
describe('PlayerScoresRepository.credit', () => {
  const repository = new PlayerScoresRepository();
  const playerId = '7f8e9d0c-1b2a-4c3d-8e4f-5a6b7c8d9e0f';

  it('passes 10^14 as the upper bound of the total', async () => {
    const { tx, values } = transactionAffecting(1);

    await expect(repository.credit(tx, playerId, '25.500000')).resolves.toBeUndefined();

    expect(values()).toEqual([playerId, '25.500000', '100000000000000']);
  });

  it('rejects a credit that updated no row as a permanent SCORE_OUT_OF_RANGE', async () => {
    const { tx } = transactionAffecting(0);

    await expect(repository.credit(tx, playerId, '0.000001')).rejects.toMatchObject({
      code: ErrorCode.SCORE_OUT_OF_RANGE,
      category: 'permanent',
      details: { playerId, amount: '0.000001' },
    });
  });
});
