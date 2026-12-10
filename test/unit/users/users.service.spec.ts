import type { PinoLogger } from 'nestjs-pino';

import { ApiException } from '../../../apps/api/src/common/filters/api-exception';
import { Prisma } from '../../../apps/api/src/infrastructure/database/generated/prisma/client';
import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import type { AuditService } from '../../../apps/api/src/modules/audit/audit.service';
import { AuthMetrics } from '../../../apps/api/src/modules/auth/auth.metrics';
import type { IamTransactions } from '../../../apps/api/src/modules/users/iam-transactions.service';
import type { UsersRepository } from '../../../apps/api/src/modules/users/users.repository';
import { UsersService } from '../../../apps/api/src/modules/users/users.service';
import type { UserProfile } from '../../../apps/api/src/modules/users/user.types';
import { metricValue } from '../../support/metrics';

const ADMIN_ID = '550e8400-e29b-41d4-a716-4466554400aa';
const PLAYER_ID = '550e8400-e29b-41d4-a716-446655440000';
const TX = { tx: true };

const profile = (overrides: Partial<UserProfile>): UserProfile => ({
  id: PLAYER_ID,
  email: 'player@example.com',
  role: 'PLAYER',
  status: 'ACTIVE',
  createdAt: '2026-12-10T00:00:00.000Z',
  ...overrides,
});

/** Ошибка драйвера с SQLSTATE в форме Prisma + adapter-pg. */
function uniqueViolation(): Error {
  return new Prisma.PrismaClientKnownRequestError(
    'duplicate key value violates unique constraint "users_email_key"',
    {
      code: 'P2010',
      clientVersion: '7.10.1',
      meta: { driverAdapterError: { cause: { originalCode: '23505', kind: 'postgres' } } },
    },
  );
}

async function rejectionOf(promise: Promise<unknown>): Promise<ApiException> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ApiException)) {
    throw new Error(`Expected an ApiException, got ${String(error)}`);
  }
  return error;
}

/** §23.3, §23.11: регистрация в одной транзакции, блокировка с аудитом и отзывом сессий. */
describe('UsersService', () => {
  let repository: Record<
    | 'insertUser'
    | 'insertInitialScore'
    | 'findById'
    | 'lockById'
    | 'setStatus'
    | 'revokeAllSessions',
    jest.Mock
  >;
  let audit: { record: jest.Mock };
  let transactions: { run: jest.Mock };
  let metrics: MetricsService;
  let logger: { warn: jest.Mock };
  let users: UsersService;

  beforeEach(() => {
    repository = {
      insertUser: jest.fn().mockResolvedValue(profile({})),
      insertInitialScore: jest.fn().mockResolvedValue(undefined),
      findById: jest.fn(),
      lockById: jest.fn(),
      setStatus: jest.fn().mockResolvedValue(undefined),
      revokeAllSessions: jest.fn().mockResolvedValue(2),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    transactions = { run: jest.fn((work: (tx: unknown) => Promise<unknown>) => work(TX)) };
    metrics = new MetricsService();
    logger = { warn: jest.fn() };
    users = new UsersService(
      repository as unknown as UsersRepository,
      transactions as unknown as IamTransactions,
      audit as unknown as AuditService,
      new AuthMetrics(metrics),
      logger as unknown as PinoLogger,
    );
  });

  describe('registerPlayer', () => {
    it('inserts the PLAYER and its zero score row in one transaction', async () => {
      await users.registerPlayer({ email: ' Player@Example.com', passwordHash: 'hash' });

      expect(transactions.run).toHaveBeenCalledTimes(1);
      expect(repository.insertUser).toHaveBeenCalledWith(TX, {
        email: 'player@example.com',
        passwordHash: 'hash',
        role: 'PLAYER',
      });
      expect(repository.insertInitialScore).toHaveBeenCalledWith(TX, PLAYER_ID);
    });

    it('propagates a failure of the score insert so the transaction rolls back', async () => {
      repository.insertInitialScore.mockRejectedValue(new Error('insert failed'));

      await expect(
        users.registerPlayer({ email: 'player@example.com', passwordHash: 'hash' }),
      ).rejects.toThrow('insert failed');
    });

    it('maps a unique violation of the email to 409 EMAIL_ALREADY_REGISTERED', async () => {
      repository.insertUser.mockRejectedValue(uniqueViolation());

      const error = await rejectionOf(
        users.registerPlayer({ email: 'player@example.com', passwordHash: 'hash' }),
      );

      expect(error.getStatus()).toBe(409);
      expect(error.code).toBe('EMAIL_ALREADY_REGISTERED');
      expect(repository.insertInitialScore).not.toHaveBeenCalled();
    });

    it('creates an administrator without a score row', async () => {
      repository.insertUser.mockResolvedValue(profile({ role: 'ADMIN' }));

      await users.createAdmin({ email: 'admin@example.com', passwordHash: 'hash' });

      expect(repository.insertUser).toHaveBeenCalledWith(
        TX,
        expect.objectContaining({ role: 'ADMIN' }),
      );
      expect(repository.insertInitialScore).not.toHaveBeenCalled();
    });
  });

  describe('block', () => {
    const command = { actorId: ADMIN_ID, targetId: PLAYER_ID, reason: 'Fraud', requestId: 'req-1' };

    beforeEach(() => {
      repository.findById.mockResolvedValue(
        profile({ id: ADMIN_ID, email: 'admin@example.com', role: 'ADMIN' }),
      );
      repository.lockById.mockResolvedValue(profile({}));
    });

    it('blocks, revokes all sessions and writes the audit record in the same transaction', async () => {
      const result = await users.block(command);

      expect(result).toEqual({
        user: profile({ status: 'BLOCKED' }),
        changed: true,
        revokedSessions: 2,
      });
      expect(repository.setStatus).toHaveBeenCalledWith(TX, PLAYER_ID, 'BLOCKED');
      expect(repository.revokeAllSessions).toHaveBeenCalledWith(TX, PLAYER_ID);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: ADMIN_ID,
          actor: 'admin@example.com',
          action: 'user.block',
          target: `user:${PLAYER_ID}`,
          reason: 'Fraud',
          requestId: 'req-1',
        }),
        TX,
      );
      expect(
        metricValue(await metrics.render(), 'auth_sessions_revoked_total', { reason: 'blocked' }),
      ).toBe(2);
    });

    it('unblocks without touching sessions', async () => {
      repository.lockById.mockResolvedValue(profile({ status: 'BLOCKED' }));

      const result = await users.unblock(command);

      expect(result.changed).toBe(true);
      expect(repository.setStatus).toHaveBeenCalledWith(TX, PLAYER_ID, 'ACTIVE');
      expect(repository.revokeAllSessions).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'user.unblock' }),
        TX,
      );
    });

    it('answers 404 USER_NOT_FOUND for an unknown target', async () => {
      repository.lockById.mockResolvedValue(null);

      const error = await rejectionOf(users.block(command));

      expect(error.getStatus()).toBe(404);
      expect(error.code).toBe('USER_NOT_FOUND');
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('does not let an administrator block themselves', async () => {
      const error = await rejectionOf(users.block({ ...command, targetId: ADMIN_ID }));

      expect(error.getStatus()).toBe(409);
      expect(repository.setStatus).not.toHaveBeenCalled();
    });

    it.each([
      ['a blocked administrator', profile({ id: ADMIN_ID, role: 'ADMIN', status: 'BLOCKED' })],
      ['a demoted administrator', profile({ id: ADMIN_ID, role: 'PLAYER' })],
      ['a deleted administrator', null],
    ])('rechecks the actor in the database: %s gets 403', async (_case, actor) => {
      repository.findById.mockResolvedValue(actor);

      const error = await rejectionOf(users.block(command));

      expect(error.getStatus()).toBe(403);
      expect(repository.setStatus).not.toHaveBeenCalled();
    });
  });
});
