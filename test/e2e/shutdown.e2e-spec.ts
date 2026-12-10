import { type AppConfig, appConfig } from '../../apps/api/src/config/configuration';
import { BET_EVENTS_QUEUE } from '../../apps/api/src/infrastructure/rabbitmq/rabbitmq.constants';
import { PlayerScoresRepository } from '../../apps/api/src/modules/bets/player-scores.repository';
import { BrokerProbe } from '../support/broker';
import { countBets, countRows, resetDatabase, scoreLedgerMismatches } from '../support/database';
import { createE2eApp } from '../support/e2e';
import { registerPlayersOf, settledEvent } from '../support/events';
import { HoldingPlayerScoresRepository } from '../support/failpoints';
import { metricValue } from '../support/metrics';
import { eventually } from '../support/wait';

const EVENTS = 60;

/**
 * Graceful shutdown Worker-а посреди потока событий (§8.2, §22.4, DEC-027) на реальных
 * RabbitMQ и PostgreSQL: процесс сразу перестаёт брать новые сообщения, дожидается начатой
 * обработки и только потом закрывает каналы и пул. Оставшиеся события обрабатывает
 * следующий экземпляр Worker-а — ни одно не потеряно и не учтено дважды. API при этом
 * продолжает работать: события обрабатывает только Worker.
 */
describe('Graceful shutdown', () => {
  let broker: BrokerProbe;

  beforeAll(async () => {
    broker = await BrokerProbe.open();
  });

  afterAll(async () => {
    await broker?.close();
  });

  it('finishes the events in flight, leaves the rest in the queue and loses none', async () => {
    await broker.purgeAll();
    const e2e = await createE2eApp({
      workerOverrides: [
        { provide: PlayerScoresRepository, useClass: HoldingPlayerScoresRepository },
      ],
    });
    const scores = e2e.worker.get<PlayerScoresRepository, HoldingPlayerScoresRepository>(
      PlayerScoresRepository,
    );
    const prefetch = e2e.worker.get<AppConfig>(appConfig.KEY).rabbitmq.prefetch;
    const first = e2e;
    let closing: Promise<void> | undefined;

    try {
      await resetDatabase(first.prisma);
      const events = Array.from({ length: EVENTS }, () => settledEvent({ winAmount: '10.00' }));
      await registerPlayersOf(first.prisma, ...events);
      for (const event of events) {
        await first.producer.publish(event);
      }

      // В обработке ровно prefetch сообщений: транзакции открыты, ACK не отправлен.
      await eventually(() => expect(scores.waiting).toBe(prefetch));
      expect(await broker.depth(BET_EVENTS_QUEUE)).toBe(EVENTS - prefetch);

      const logStart = first.logs.records.length;
      closing = first.stopWorker();

      // Приём новых сообщений остановлен сразу, обработка начатых ещё идёт.
      await eventually(async () => expect(await broker.consumers(BET_EVENTS_QUEUE)).toBe(0));
      expect(scores.waiting).toBe(prefetch);

      scores.release();
      await closing;

      const shutdown = first.logs.records.slice(logStart);
      const withMessage = (message: string) => shutdown.filter((r) => r.message === message);
      expect(withMessage('Waiting for in-flight messages').map((r) => r.inFlight)).toEqual([
        prefetch,
      ]);
      expect(withMessage('Shutdown timeout reached with messages in flight')).toEqual([]);
      expect(withMessage('Graceful shutdown: consumers stopped')).toHaveLength(1);
      // Начатые транзакции завершились до закрытия пула: ошибок при остановке нет.
      expect(shutdown.filter((r) => r.level === 'error')).toEqual([]);

      // Подтверждены ровно начатые сообщения; остальные ждут в очереди, в DLQ ничего.
      expect(await broker.depth(BET_EVENTS_QUEUE)).toBe(EVENTS - prefetch);
      expect(await broker.retryDepth()).toBe(0);
      expect(await broker.deadLetterDepth()).toBe(0);

      // Новый экземпляр Worker-а — без failpoint; у него свои метрики (счётчики с нуля).
      await first.startWorker({ workerOverrides: [] });
      const app = first;
      await eventually(
        async () =>
          expect(
            await countBets(
              app.prisma,
              events.map((e) => e.betId),
            ),
          ).toBe(EVENTS),
        { timeoutMs: 20_000 },
      );
      // Второй экземпляр обработал только оставшиеся события: повторных доставок не было.
      await eventually(async () => {
        const metrics = await app.workerMetrics();
        expect(
          metricValue(metrics, 'bet_events_processed_total', { event_type: 'bet.settled' }),
        ).toBe(EVENTS - prefetch);
        expect(
          metricValue(metrics, 'bet_events_duplicate_total', { event_type: 'bet.settled' }) ?? 0,
        ).toBe(0);
      });
      expect(await countRows(app.prisma, 'processed_events')).toBe(EVENTS);
      expect(await countRows(app.prisma, 'score_ledger')).toBe(EVENTS);
      expect(await scoreLedgerMismatches(app.prisma)).toEqual([]);
      expect(await broker.depth(BET_EVENTS_QUEUE)).toBe(0);
    } finally {
      scores.release();
      await closing?.catch(() => undefined);
      await first.close();
    }
  });
});
