import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { ApiErrorCode, ApiException } from '../../common/filters/api-exception';
import { sqlStateOf } from '../../infrastructure/database/database-errors';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import { AuditAction, AuditService } from '../audit/audit.service';
import { AuthMetrics } from '../auth/auth.metrics';
import { IamTransactions } from './iam-transactions.service';
import { UsersRepository } from './users.repository';
import { normalizeEmail, type UserProfile, type UserRole, type UserStatus } from './user.types';

/** unique_violation: email уже занят (индекс users_email_key). */
const UNIQUE_VIOLATION = '23505';

export interface NewUser {
  email: string;
  passwordHash: string;
}

export interface StatusChangeCommand {
  actorId: string;
  targetId: string;
  reason: string;
  requestId?: string;
}

export interface StatusChangeResult {
  user: UserProfile;
  /** false — статус уже был таким (повторный запрос), сессии не трогались. */
  changed: boolean;
  revokedSessions: number;
}

export const emailAlreadyRegistered = (): ApiException =>
  new ApiException(
    HttpStatus.CONFLICT,
    ApiErrorCode.EMAIL_ALREADY_REGISTERED,
    'Email is already registered',
  );

/**
 * Пользователи (§23.3). Регистрация PLAYER — одна транзакция: users + нулевая строка
 * player_scores (§23.3.1); сбой любой вставки откатывает обе. ADMIN создаётся только CLI и
 * строки в player_scores не получает: в рейтинге участвуют только игроки (§30.1).
 */
@Injectable()
export class UsersService {
  constructor(
    private readonly users: UsersRepository,
    private readonly transactions: IamTransactions,
    private readonly audit: AuditService,
    private readonly authMetrics: AuthMetrics,
    @InjectPinoLogger(UsersService.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * Регистрирует игрока. Внутри переданной транзакции (регистрация вместе с сессией) или в
   * собственной. Конфликт email → 409 EMAIL_ALREADY_REGISTERED.
   */
  async registerPlayer(input: NewUser, tx?: TransactionClient): Promise<UserProfile> {
    if (tx) {
      return this.insertPlayer(tx, input);
    }
    return this.transactions.run((ownTx) => this.insertPlayer(ownTx, input));
  }

  /** Создание администратора (только CLI, §23.3.2): без строки рейтинга. */
  async createAdmin(input: NewUser, tx?: TransactionClient): Promise<UserProfile> {
    const work = (client: TransactionClient): Promise<UserProfile> =>
      this.insertUser(client, input, 'ADMIN');
    return tx ? work(tx) : this.transactions.run(work);
  }

  findById(id: string): Promise<UserProfile | null> {
    return this.users.findById(id);
  }

  block(command: StatusChangeCommand): Promise<StatusChangeResult> {
    return this.changeStatus(command, 'BLOCKED');
  }

  unblock(command: StatusChangeCommand): Promise<StatusChangeResult> {
    return this.changeStatus(command, 'ACTIVE');
  }

  private async insertPlayer(tx: TransactionClient, input: NewUser): Promise<UserProfile> {
    const user = await this.insertUser(tx, input, 'PLAYER');
    await this.users.insertInitialScore(tx, user.id);
    return user;
  }

  private async insertUser(
    tx: TransactionClient,
    input: NewUser,
    role: UserRole,
  ): Promise<UserProfile> {
    try {
      return await this.users.insertUser(tx, {
        email: normalizeEmail(input.email),
        passwordHash: input.passwordHash,
        role,
      });
    } catch (error) {
      if (sqlStateOf(error) === UNIQUE_VIOLATION) {
        throw emailAlreadyRegistered();
      }
      throw error;
    }
  }

  /**
   * Блокировка/разблокировка (§23.11): одна транзакция — проверка администратора, смена статуса,
   * при блокировке отзыв всех сессий и refresh token families, запись admin_audit_log.
   * Access tokens заблокированного пользователя отклоняются сразу после commit: JwtAuthGuard
   * проверяет статус пользователя и сессию `sid` по БД на каждом запросе (§23.12).
   */
  private async changeStatus(
    command: StatusChangeCommand,
    status: UserStatus,
  ): Promise<StatusChangeResult> {
    const action = status === 'BLOCKED' ? AuditAction.USER_BLOCK : AuditAction.USER_UNBLOCK;
    const result = await this.transactions.run(async (tx) => {
      const actor = await this.users.findById(command.actorId, tx);
      // JwtAuthGuard уже сверил роль и статус с БД; здесь — повторно внутри транзакции изменения.
      if (!actor || actor.role !== 'ADMIN' || actor.status !== 'ACTIVE') {
        throw new ApiException(
          HttpStatus.FORBIDDEN,
          ApiErrorCode.FORBIDDEN,
          'Insufficient permissions',
        );
      }
      if (status === 'BLOCKED' && command.targetId === command.actorId) {
        throw new ApiException(
          HttpStatus.CONFLICT,
          ApiErrorCode.CONFLICT,
          'Administrators cannot block themselves',
        );
      }
      const target = await this.users.lockById(tx, command.targetId);
      if (!target) {
        throw new ApiException(HttpStatus.NOT_FOUND, ApiErrorCode.USER_NOT_FOUND, 'User not found');
      }
      const changed = target.status !== status;
      if (changed) {
        await this.users.setStatus(tx, target.id, status);
      }
      // Повторная блокировка всё равно отзывает сессии: вдруг какая-то создана в гонке.
      const revokedSessions =
        status === 'BLOCKED' ? await this.users.revokeAllSessions(tx, target.id) : 0;
      await this.audit.record(
        {
          actorId: actor.id,
          actor: actor.email,
          action,
          target: `user:${target.id}`,
          reason: command.reason,
          requestId: command.requestId,
          details: { previousStatus: target.status, status, changed, revokedSessions },
        },
        tx,
      );
      return { user: { ...target, status }, changed, revokedSessions };
    });

    if (result.revokedSessions > 0) {
      this.authMetrics.sessionsRevoked.inc({ reason: 'blocked' }, result.revokedSessions);
    }
    this.logger.warn(
      {
        securityEvent: action,
        actorId: command.actorId,
        targetUserId: command.targetId,
        changed: result.changed,
        revokedSessions: result.revokedSessions,
        requestId: command.requestId,
      },
      status === 'BLOCKED' ? 'User blocked by administrator' : 'User unblocked by administrator',
    );
    return result;
  }
}
