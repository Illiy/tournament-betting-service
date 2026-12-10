import { BrokerProbe } from '../support/broker';
import { findBet, ledgerEntries, resetDatabase } from '../support/database';
import { createE2eApp, type E2eApp } from '../support/e2e';
import { createTestUser } from '../support/players';
import { removeTestRateSnapshots } from '../support/rate-snapshots';
import { eventually } from '../support/wait';

/**
 * §12.4 «Изменение курса после settlement → rollback списывает исходные очки», §28.3–28.4.
 * Курс меняется так же, как в эксплуатации: новые CURRENCY_RATES_USD с более поздним
 * CURRENCY_RATES_EFFECTIVE_FROM и перезапуск Worker. Ставка хранит курс и версию snapshot,
 * по которым рассчитана; курс выбирается по settledAt события, а не по конфигу Worker.
 */
describe('Rate change after settlement', () => {
  let broker: BrokerProbe;
  let e2e: E2eApp;

  beforeAll(async () => {
    broker = await BrokerProbe.open();
    await broker.purgeAll();
    e2e = await createE2eApp();
    await resetDatabase(e2e.prisma);
  });

  afterAll(async () => {
    // Версия курсов этого теста не должна достаться следующим наборам.
    if (e2e) {
      await resetDatabase(e2e.prisma);
      await removeTestRateSnapshots(e2e.prisma);
      await e2e.close();
    }
    await broker?.close();
  });

  it('debits the points awarded at settlement, not the amount at the new rate', async () => {
    const playerId = await createTestUser(e2e.prisma);
    const freshPlayerId = await createTestUser(e2e.prisma);
    const latePlayerId = await createTestUser(e2e.prisma);

    // Версия 1 (.env.test): EUR = 1.08 USD.
    const settled = await e2e.producer.publishSettled({
      playerId,
      currency: 'EUR',
      stake: '20.00',
      winAmount: '100.00',
    });
    await e2e.waitForScore(playerId, '108.000000');
    const v1 = await findBet(e2e.prisma, settled.betId);

    // Версия 2: EUR = 2 USD начиная с момента после первой ставки.
    const switchAt = new Date(Date.now() + 1);
    await e2e.restartWorker({
      env: {
        CURRENCY_RATES_USD: 'USD:1,EUR:2,THB:0.031,BTC:95000',
        CURRENCY_SCALES: 'USD:2,EUR:2,THB:2,BTC:8',
        CURRENCY_RATES_EFFECTIVE_FROM: switchAt.toISOString(),
      },
    });

    // Новая ставка (settledAt после смены) считается по новому курсу.
    const fresh = await e2e.producer.publishSettled({
      playerId: freshPlayerId,
      currency: 'EUR',
      stake: '20.00',
      winAmount: '100.00',
      settledAt: new Date(switchAt.getTime() + 1000).toISOString(),
    });
    await e2e.waitForScore(freshPlayerId, '200.000000');
    const v2 = await findBet(e2e.prisma, fresh.betId);
    expect(v2?.rateConfigVersion).toMatch(/^[0-9a-f]{64}$/);
    expect(v2?.rateConfigVersion).not.toBe(v1?.rateConfigVersion);

    // Запоздавшая доставка (§28.4): settledAt до смены — курс прежней версии.
    const late = await e2e.producer.publishSettled({
      playerId: latePlayerId,
      currency: 'EUR',
      stake: '20.00',
      winAmount: '100.00',
      settledAt: new Date(switchAt.getTime() - 1000).toISOString(),
    });
    await e2e.waitForScore(latePlayerId, '108.000000');
    await expect(findBet(e2e.prisma, late.betId)).resolves.toMatchObject({
      exchangeRateUsd: '1.0800000000',
      rateConfigVersion: v1?.rateConfigVersion,
    });

    // Rollback ставки версии 1 списывает начисленные 108, а не 100 × 2.
    await e2e.producer.publishRollback({ betId: settled.betId, playerId });
    await e2e.waitForScore(playerId, '0.000000');
    await eventually(async () => {
      await expect(findBet(e2e.prisma, settled.betId)).resolves.toMatchObject({
        status: 'ROLLED_BACK',
        exchangeRateUsd: '1.0800000000',
        scoreAwarded: '108.000000',
        rateConfigVersion: v1?.rateConfigVersion,
      });
    });
    expect(await ledgerEntries(e2e.prisma, { betId: settled.betId })).toEqual([
      expect.objectContaining({ type: 'CREDIT', amount: '108.000000' }),
      expect.objectContaining({ type: 'DEBIT', amount: '108.000000' }),
    ]);
    expect(await broker.deadLetterDepth()).toBe(0);
  });
});
