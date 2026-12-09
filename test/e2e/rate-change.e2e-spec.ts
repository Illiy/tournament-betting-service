import { BrokerProbe } from '../support/broker';
import { findBet, ledgerEntries, resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';

/**
 * §12.4 «Изменение курса после settlement → rollback списывает исходные очки».
 * Курс меняется так же, как в эксплуатации: CURRENCY_RATES_USD новой версии приложения.
 */
describe('Rate change after settlement', () => {
  let broker: BrokerProbe;
  let running: E2eApp | undefined;

  beforeAll(async () => {
    broker = await BrokerProbe.open();
    await broker.purgeAll();
  });

  afterAll(async () => {
    await running?.close();
    await broker?.close();
  });

  it('debits the points awarded at settlement, not the amount at the new rate', async () => {
    // Версия 1: EUR = 1.08 USD.
    running = await createE2eApp();
    await resetDatabase(running.prisma);
    const settled = await running.producer.publishSettled({
      currency: 'EUR',
      stake: '20.00',
      winAmount: '100.00',
    });
    await running.waitForScore(settled.playerId, '108.000000');
    await running.close();
    running = undefined;

    // Версия 2: EUR = 2 USD. Новые ставки считаются по новому курсу.
    running = await createE2eApp({ env: { CURRENCY_RATES_USD: 'USD:1,EUR:2' } });
    const fresh = await running.producer.publishSettled({
      currency: 'EUR',
      stake: '20.00',
      winAmount: '100.00',
    });
    await running.waitForScore(fresh.playerId, '200.000000');

    await running.producer.publishRollback({ betId: settled.betId, playerId: settled.playerId });

    await running.waitForScore(settled.playerId, '0.000000');
    expect(await ledgerEntries(running.prisma, { betId: settled.betId })).toEqual([
      expect.objectContaining({ type: 'CREDIT', amount: '108.000000' }),
      expect.objectContaining({ type: 'DEBIT', amount: '108.000000' }),
    ]);
    await expect(findBet(running.prisma, settled.betId)).resolves.toMatchObject({
      status: 'ROLLED_BACK',
      exchangeRateUsd: '1.0800000000',
      scoreAwarded: '108.000000',
    });
  });
});
