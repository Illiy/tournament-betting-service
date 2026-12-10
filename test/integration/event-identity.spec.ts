import { ErrorCode } from '../../apps/api/src/common/exceptions/error-codes';
import { EventIdConflictError } from '../../apps/api/src/common/exceptions/event-processing.exceptions';
import { BetsRepository } from '../../apps/api/src/modules/bets/bets.repository';
import {
  countRows,
  findBet,
  ledgerEntries,
  playerScore,
  resetDatabase,
  scoreLedgerMismatches,
  waitForBlockedSessions,
} from '../support/database';
import { registerPlayersOf, rollbackEvent, settledEvent } from '../support/events';
import { lockTaken, PausingBetsRepository } from '../support/failpoints';
import {
  createIntegrationContext,
  failureOf,
  type IntegrationContext,
  withIntegrationContext,
} from '../support/integration';

/**
 * Повторно использованный eventId (§26.7): повтор с тем же содержимым — дубликат,
 * с другим типом или содержимым — integrity error EVENT_ID_CONFLICT (permanent, в DLQ),
 * ничего не применяется.
 */
describe('Event identity in the inbox', () => {
  let ctx: IntegrationContext;

  beforeAll(async () => {
    ctx = await createIntegrationContext();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await resetDatabase(ctx.prisma);
  });

  afterEach(async () => {
    await expect(scoreLedgerMismatches(ctx.prisma)).resolves.toEqual([]);
  });

  async function storedHash(eventId: string): Promise<string | null> {
    const rows = await ctx.prisma.$queryRaw<Array<{ payload_hash: string | null }>>`
      SELECT payload_hash FROM processed_events WHERE event_id = ${eventId}::uuid
    `;
    return rows[0]?.payload_hash ?? null;
  }

  it('stores the fingerprint of every processed event', async () => {
    const settled = settledEvent();
    await registerPlayersOf(ctx.prisma, settled);
    await ctx.settled.handle(settled);
    const rollback = rollbackEvent(settled);
    await ctx.rollback.handle(rollback);

    await expect(storedHash(settled.eventId)).resolves.toMatch(/^[0-9a-f]{64}$/);
    await expect(storedHash(rollback.eventId)).resolves.toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a settlement that reuses an eventId with other content and applies nothing', async () => {
    const original = settledEvent({ winAmount: '25.50' });
    const reused = settledEvent({ eventId: original.eventId, winAmount: '999.00' });
    await registerPlayersOf(ctx.prisma, original, reused);
    await ctx.settled.handle(original);

    const error = await failureOf(ctx.settled.handle(reused));

    expect(error).toBeInstanceOf(EventIdConflictError);
    expect(error).toMatchObject({
      code: ErrorCode.EVENT_ID_CONFLICT,
      category: 'permanent',
      details: { eventId: original.eventId, registeredEventType: 'bet.settled' },
    });
    await expect(findBet(ctx.prisma, reused.betId)).resolves.toBeNull();
    await expect(playerScore(ctx.prisma, reused.playerId)).resolves.toBe('0.000000');
    await expect(playerScore(ctx.prisma, original.playerId)).resolves.toBe('25.500000');
    await expect(countRows(ctx.prisma, 'processed_events')).resolves.toBe(1);
  });

  it('rejects a rollback that reuses the eventId of a settlement', async () => {
    const settled = settledEvent();
    await registerPlayersOf(ctx.prisma, settled);
    await ctx.settled.handle(settled);

    const error = await failureOf(
      ctx.rollback.handle(rollbackEvent(settled, { eventId: settled.eventId })),
    );

    expect(error).toMatchObject({
      code: ErrorCode.EVENT_ID_CONFLICT,
      details: { registeredEventType: 'bet.settled' },
    });
    expect((await findBet(ctx.prisma, settled.betId))?.status).toBe('SETTLED');
    await expect(ledgerEntries(ctx.prisma)).resolves.toHaveLength(1);
  });

  it('rejects a rollback that reuses an eventId for another bet', async () => {
    const first = settledEvent();
    const second = settledEvent();
    await registerPlayersOf(ctx.prisma, first, second);
    await ctx.settled.handle(first);
    await ctx.settled.handle(second);
    const rollback = rollbackEvent(first);
    await ctx.rollback.handle(rollback);

    await expect(
      ctx.rollback.handle(rollbackEvent(second, { eventId: rollback.eventId })),
    ).rejects.toMatchObject({ code: ErrorCode.EVENT_ID_CONFLICT });

    expect((await findBet(ctx.prisma, second.betId))?.status).toBe('SETTLED');
    await expect(playerScore(ctx.prisma, second.playerId)).resolves.toBe('25.500000');
  });

  it('treats the same event written differently as a duplicate', async () => {
    const original = settledEvent({
      stake: '50.00',
      winAmount: '120.50',
      settledAt: '2026-05-04T13:15:30.500+03:00',
      occurredAt: '2026-05-04T10:15:31Z',
    });
    await registerPlayersOf(ctx.prisma, original);
    await ctx.settled.handle(original);
    // Те же значения в другой записи и с другим временем публикации.
    const resent = {
      ...original,
      stake: '50',
      winAmount: '120.5000',
      settledAt: '2026-05-04T10:15:30.5Z',
      occurredAt: '2026-05-04T10:20:00Z',
    };

    await expect(ctx.settled.handle(resent)).resolves.toEqual({ outcome: 'duplicate' });
    await expect(playerScore(ctx.prisma, original.playerId)).resolves.toBe('120.500000');
  });

  // §26.7: у каждой строки inbox есть отпечаток содержимого — без него повтор не отличить
  // от повторно использованного eventId.
  it('keeps a fingerprint in every inbox row', async () => {
    const event = settledEvent();
    await registerPlayersOf(ctx.prisma, event);
    await ctx.settled.handle(event);

    await expect(
      ctx.prisma.$executeRaw`
        UPDATE processed_events SET payload_hash = NULL WHERE event_id = ${event.eventId}::uuid
      `,
    ).rejects.toThrow(/payload_hash|null value/i);
  });

  it('treats a reused eventId of another version of the same bet as a conflict', async () => {
    const settled = settledEvent();
    await registerPlayersOf(ctx.prisma, settled);
    await ctx.settled.handle(settled);

    // Тот же eventId, та же ставка, но другая версия — это другое событие.
    await expect(ctx.settled.handle({ ...settled, betVersion: 2 })).rejects.toMatchObject({
      code: ErrorCode.EVENT_ID_CONFLICT,
    });
    await expect(countRows(ctx.prisma, 'processed_events')).resolves.toBe(1);
  });

  it('rejects a reused eventId that waited for the uncommitted original', async () => {
    const original = settledEvent({ winAmount: '25.50' });
    const reused = settledEvent({ eventId: original.eventId, winAmount: '999.00' });
    await registerPlayersOf(ctx.prisma, original, reused);

    await withIntegrationContext(
      { overrides: [{ provide: BetsRepository, useClass: PausingBetsRepository }] },
      async (paused) => {
        const hold = (paused.get(BetsRepository) as PausingBetsRepository).holdNextLock();
        const first = paused.settled.handle(original);
        try {
          await lockTaken(hold, first);
          const second = paused.settled.handle(reused).then(
            () => undefined,
            (error: unknown) => error,
          );
          // Вторая транзакция ждёт незафиксированную регистрацию того же eventId.
          await waitForBlockedSessions(ctx.prisma);
          hold.release();

          await expect(first).resolves.toEqual({ outcome: 'processed' });
          await expect(second).resolves.toMatchObject({ code: ErrorCode.EVENT_ID_CONFLICT });
        } finally {
          hold.release();
        }
      },
    );

    await expect(findBet(ctx.prisma, reused.betId)).resolves.toBeNull();
    await expect(playerScore(ctx.prisma, original.playerId)).resolves.toBe('25.500000');
  });
});
