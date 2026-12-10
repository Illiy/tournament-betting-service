import { randomUUID } from 'node:crypto';

import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';

import type { PinoLogger } from 'nestjs-pino';

import { configModuleOptions, loadAppConfig } from '../../apps/api/src/config/configuration';
import { PrismaService } from '../../apps/api/src/infrastructure/database/prisma.service';
import { LoggerModule } from '../../apps/api/src/infrastructure/logger/logger.module';
import { MetricsService } from '../../apps/api/src/infrastructure/metrics/metrics.service';
import { ReconciliationService } from '../../apps/api/src/modules/reconciliation/reconciliation.service';
import { CurrencyRateSnapshotService } from '../../apps/api/src/modules/scoring/currency-rate-snapshot.service';
import { CurrencyRateSnapshotsRepository } from '../../apps/api/src/modules/scoring/currency-rate-snapshots.repository';
import { resetDatabase } from '../support/database';
import { createTestUser } from '../support/players';

/**
 * Сверка журнала и проекции (§32) на реальном PostgreSQL. Состояние ставок задаётся SQL
 * владельца схемы — так можно смоделировать расхождение, которое обычный код не допускает.
 */
describe('Reconciliation (§32)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let service: ReconciliationService;
  /** Версия курсов .env.test: действует на NOW(), USD в ней — 1. */
  let rateVersion: string;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot(configModuleOptions('cli')), LoggerModule.forRoot()],
      providers: [PrismaService, ReconciliationService],
    }).compile();
    prisma = moduleRef.get(PrismaService);
    service = moduleRef.get(ReconciliationService);
    // Версия курсов из .env.test, как после старта Worker: ставки тестов ссылаются на неё.
    await resetDatabase(prisma);
    const rates = new CurrencyRateSnapshotService(
      new CurrencyRateSnapshotsRepository(),
      prisma,
      new MetricsService(),
      loadAppConfig(process.env, 'worker'),
      { info: jest.fn(), warn: jest.fn() } as unknown as PinoLogger,
    );
    rateVersion = (await rates.registerConfiguredSnapshot()).rateConfigVersion;
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
  });

  const hash = () => randomUUID().replaceAll('-', '').padEnd(64, '0');

  /** Ставка со статусом и записями журнала, как после обработки событий. */
  async function bet(
    playerId: string,
    status: 'SETTLED' | 'ROLLED_BACK',
    score: string,
    ledger: { credit?: boolean; debit?: boolean } = {
      credit: true,
      debit: status === 'ROLLED_BACK',
    },
  ): Promise<string> {
    const betId = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO bets (bet_id, player_id, currency, stake, win_amount, exchange_rate_usd,
                        rate_config_version, score_awarded, status, bet_version, settled_at)
      VALUES (${betId}::uuid, ${playerId}::uuid, 'USD', 10, ${score}::numeric, 1, ${rateVersion},
              ${score}::numeric, ${status}::bet_status, ${status === 'SETTLED' ? 1 : 2}, NOW())`;
    const entries: Array<['CREDIT' | 'DEBIT', string, number]> = [];
    if (ledger.credit) entries.push(['CREDIT', 'bet.settled', 1]);
    if (ledger.debit) entries.push(['DEBIT', 'bet.rollback', 2]);
    for (const [type, eventType, version] of entries) {
      const eventId = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO processed_events (event_id, event_type, payload_hash, bet_id, bet_version)
        VALUES (${eventId}::uuid, ${eventType}, ${hash()}, ${betId}::uuid, ${version})`;
      await prisma.$executeRaw`
        INSERT INTO score_ledger (player_id, bet_id, event_id, type, amount)
        VALUES (${playerId}::uuid, ${betId}::uuid, ${eventId}::uuid, ${type}::ledger_entry_type,
                ${score}::numeric)`;
    }
    const delta = status === 'SETTLED' && ledger.credit && !ledger.debit ? score : '0';
    await prisma.$executeRaw`
      UPDATE player_scores SET total_score = total_score + ${delta}::numeric
      WHERE player_id = ${playerId}::uuid`;
    return betId;
  }

  it('reports a consistent state for players with and without bets', async () => {
    const fresh = await createTestUser(prisma);
    const winner = await createTestUser(prisma);
    const rolledBack = await createTestUser(prisma);
    await createTestUser(prisma, { role: 'ADMIN' });
    await bet(winner, 'SETTLED', '76.140000');
    await bet(rolledBack, 'ROLLED_BACK', '50.000000');

    const report = await service.check();

    expect(report.consistent).toBe(true);
    expect(report.scoreMismatches).toEqual([]);
    expect(report.playersWithoutScoreRow).toEqual([]);
    expect(report.betIssues).toEqual([]);
    expect(report.rateIssues).toEqual([]);
    expect(report.playersChecked).toBe(3);
    expect(fresh).toBeDefined();
  });

  it('detects a projection that drifted from the ledger and rebuilds it with an audit record', async () => {
    const player = await createTestUser(prisma);
    await bet(player, 'SETTLED', '100.000000');
    await prisma.$executeRaw`
      UPDATE player_scores SET total_score = 130.5 WHERE player_id = ${player}::uuid`;

    const report = await service.check();
    expect(report.consistent).toBe(false);
    expect(report.scoreMismatches).toEqual([
      {
        playerId: player,
        ledgerTotal: '100.000000',
        projectedTotal: '130.500000',
        difference: '30.500000',
      },
    ]);

    const ledgerBefore = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*) AS count FROM score_ledger`;
    const result = await service.rebuild({
      actor: 'ops@example.com',
      reason: 'integration test rebuild',
      backup: 'backups/test.dump',
    });

    expect(result.repaired).toEqual([
      { playerId: player, previous: '130.500000', rebuilt: '100.000000' },
    ]);
    expect(result.after.consistent).toBe(true);
    const [score] = await prisma.$queryRaw<Array<{ total: string }>>`
      SELECT total_score::text AS total FROM player_scores WHERE player_id = ${player}::uuid`;
    expect(score?.total).toBe('100.000000');
    // Журнал не меняется: исправляется только проекция.
    const ledgerAfter = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*) AS count FROM score_ledger`;
    expect(ledgerAfter[0]?.count).toBe(ledgerBefore[0]?.count);
    const audit = await prisma.$queryRaw<Array<{ actor: string; action: string; reason: string }>>`
      SELECT actor, action, reason FROM admin_audit_log`;
    expect(audit).toEqual([
      { actor: 'ops@example.com', action: 'scores.rebuild', reason: 'integration test rebuild' },
    ]);
  });

  it('restores the zero row of a registered PLAYER and reports scores of non-players', async () => {
    const player = await createTestUser(prisma);
    const admin = await createTestUser(prisma, { role: 'ADMIN' });
    await prisma.$executeRaw`DELETE FROM player_scores WHERE player_id = ${player}::uuid`;
    await prisma.$executeRaw`
      INSERT INTO player_scores (player_id, total_score, updated_at)
      VALUES (${admin}::uuid, 0, NOW())`;

    const report = await service.check();
    expect(report.playersWithoutScoreRow).toEqual([player]);
    expect(report.scoreRowsOfNonPlayers).toEqual([admin]);

    const result = await service.rebuild({
      actor: 'ops@example.com',
      reason: 'restore zero rows',
      backup: 'backups/test.dump',
      players: [player],
    });
    expect(result.repaired).toEqual([{ playerId: player, previous: null, rebuilt: '0.000000' }]);
    expect(result.after.playersWithoutScoreRow).toEqual([]);
  });

  it('reports bets whose ledger entries do not match their status', async () => {
    const player = await createTestUser(prisma);
    const missingCredit = await bet(player, 'SETTLED', '10.000000', { credit: false });
    const missingDebit = await bet(player, 'ROLLED_BACK', '20.000000', { credit: true });

    const report = await service.check();

    expect(report.betIssues.map((issue) => [issue.betId, issue.issue]).sort()).toEqual(
      [
        [missingCredit, 'MISSING_CREDIT'],
        [missingDebit, 'MISSING_DEBIT'],
      ].sort(),
    );
    expect(report.consistent).toBe(false);
  });

  it('reports bets whose rate is not the one of the snapshot in force at their settled_at', async () => {
    const player = await createTestUser(prisma);
    const consistent = await bet(player, 'SETTLED', '10.000000');
    const wrongVersion = await bet(player, 'SETTLED', '10.000000');
    const wrongRate = await bet(player, 'ROLLED_BACK', '10.000000');
    // Как после версии курсов, зарегистрированной задним числом, или правки в обход приложения.
    await prisma.$executeRaw`
      UPDATE bets SET rate_config_version = 'stale-version' WHERE bet_id = ${wrongVersion}::uuid`;
    await prisma.$executeRaw`
      UPDATE bets SET exchange_rate_usd = 1.5 WHERE bet_id = ${wrongRate}::uuid`;

    const report = await service.check();

    expect(report.rateIssues).toHaveLength(2);
    expect(report.rateIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          betId: wrongVersion,
          rateConfigVersion: 'stale-version',
          exchangeRateUsd: '1.0000000000',
          expectedRateConfigVersion: rateVersion,
          expectedRateUsd: '1.0000000000',
        }),
        expect.objectContaining({
          betId: wrongRate,
          rateConfigVersion: rateVersion,
          exchangeRateUsd: '1.5000000000',
          expectedRateConfigVersion: rateVersion,
          expectedRateUsd: '1.0000000000',
        }),
      ]),
    );
    expect(report.rateIssues.map((issue) => issue.betId)).not.toContain(consistent);
    expect(report.betIssues).toEqual([]);
    expect(report.consistent).toBe(false);
  });

  it('refuses a rebuild without a reason or a backup reference', async () => {
    await expect(
      service.rebuild({ actor: 'ops', reason: '', backup: 'backups/x.dump' }),
    ).rejects.toThrow('--reason');
    await expect(
      service.rebuild({ actor: 'ops', reason: 'valid reason', backup: ' ' }),
    ).rejects.toThrow('--backup');
  });
});
