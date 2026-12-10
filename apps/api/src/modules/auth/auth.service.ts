import { randomUUID } from 'node:crypto';

import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { ApiErrorCode, ApiException } from '../../common/filters/api-exception';
import { appConfig } from '../../config/configuration';
import type { TransactionClient } from '../../infrastructure/database/transaction-runner.service';
import { IamTransactions } from '../users/iam-transactions.service';
import { UsersRepository } from '../users/users.repository';
import { UsersService } from '../users/users.service';
import { normalizeEmail, type PublicUser, type UserProfile } from '../users/user.types';
import { AccessTokenService } from './access-token.service';
import { AuthMetrics } from './auth.metrics';
import { LoginAttemptsService } from './login-attempts.service';
import { PasswordHasher } from './password-hasher.service';
import { generateRefreshToken, hashRefreshToken, isRefreshTokenFormat } from './refresh-token';
import { SessionsRepository } from './sessions.repository';

/** Данные клиента для auth_sessions (§23.7): без них сессия всё равно создаётся. */
export interface ClientInfo {
  userAgent: string | null;
  ipAddress: string | null;
}

export interface Credentials {
  email: string;
  password: string;
}

/** Итог register/login/refresh: refresh token уходит только в cookie (§23.7). */
export interface AuthResult {
  user: PublicUser;
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
}

/** Новая сессия: её id попадает в claim `sid` access token, refresh token — в cookie. */
interface StartedSession {
  sessionId: string;
  refreshToken: string;
}

type RotationOutcome =
  | { kind: 'rotated'; user: PublicUser; session: StartedSession }
  | { kind: 'invalid' }
  | { kind: 'reused'; userId: string; revokedSession: boolean }
  | { kind: 'blocked'; userId: string; revokedSession: boolean };

/** Параллельный refresh успел использовать токен: транзакция откатывается целиком. */
class RotationConflictError extends Error {}

const invalidCredentials = (): ApiException =>
  new ApiException(
    HttpStatus.UNAUTHORIZED,
    ApiErrorCode.INVALID_CREDENTIALS,
    'Invalid email or password',
  );

const accountBlocked = (): ApiException =>
  new ApiException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCOUNT_BLOCKED, 'Account is blocked');

const invalidRefreshToken = (): ApiException =>
  new ApiException(
    HttpStatus.UNAUTHORIZED,
    ApiErrorCode.INVALID_REFRESH_TOKEN,
    'Refresh token is invalid or expired',
  );

/**
 * Аутентификация (§23.5–23.12): регистрация, вход, ротация refresh token, выход.
 *
 * Пароли, токены, хеши и cookie не логируются; email в логах входа не пишется (только
 * userId известного пользователя).
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly users: UsersService,
    private readonly usersRepository: UsersRepository,
    private readonly sessions: SessionsRepository,
    private readonly transactions: IamTransactions,
    private readonly hasher: PasswordHasher,
    private readonly accessTokens: AccessTokenService,
    private readonly loginAttempts: LoginAttemptsService,
    private readonly metrics: AuthMetrics,
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(AuthService.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * Регистрация игрока: users + player_scores (0) + первая сессия — одна транзакция (§23.3.1).
   * Хеш пароля считается до транзакции: Argon2id не держит соединение с базой.
   */
  async register(credentials: Credentials, client: ClientInfo): Promise<AuthResult> {
    const passwordHash = await this.hasher.hash(credentials.password);
    const { user, session } = await this.transactions.run(async (tx) => {
      const created = await this.users.registerPlayer(
        { email: credentials.email, passwordHash },
        tx,
      );
      return { user: created, session: await this.startSession(tx, created.id, client) };
    });
    this.logger.info(
      { securityEvent: 'auth.register', userId: user.id, sessionId: session.sessionId },
      'Player registered',
    );
    return this.issue(user, session);
  }

  /**
   * Вход (§23.6). Неизвестный email и неверный пароль — один ответ 401 INVALID_CREDENTIALS
   * и одинаковое время (для неизвестного email проверяется пароль против фиктивного хеша).
   * Заблокированный пользователь узнаёт о блокировке только после верного пароля. Неудачи
   * считаются по паре «email + IP клиента» (LoginAttemptsService): чужие неверные пароли
   * с другого адреса вход владельцу не закрывают.
   */
  async login(credentials: Credentials, client: ClientInfo): Promise<AuthResult> {
    this.metrics.loginAttempts.inc();
    const email = normalizeEmail(credentials.email);

    const lockedFor = await this.loginAttempts.lockedForSeconds(email, client.ipAddress);
    if (lockedFor > 0) {
      this.metrics.loginFailures.inc({ reason: 'locked' });
      throw new ApiException(
        HttpStatus.TOO_MANY_REQUESTS,
        ApiErrorCode.LOGIN_TEMPORARILY_LOCKED,
        'Too many failed login attempts, try again later',
        [],
        lockedFor,
      );
    }

    const user = await this.usersRepository.findCredentialsByEmail(email);
    const passwordValid = user
      ? await this.hasher.verify(user.passwordHash, credentials.password)
      : await this.hasher.verifyDummy(credentials.password);

    if (!user || !passwordValid) {
      const lockedNow = await this.loginAttempts.recordFailure(email, client.ipAddress);
      this.metrics.loginFailures.inc({ reason: 'invalid_credentials' });
      this.logger.warn(
        { securityEvent: 'auth.login_failed', knownUser: user !== null, lockedNow },
        'Login failed',
      );
      throw invalidCredentials();
    }
    if (user.status !== 'ACTIVE') {
      this.metrics.loginFailures.inc({ reason: 'blocked' });
      this.logger.warn(
        { securityEvent: 'auth.login_blocked', userId: user.id },
        'Blocked user tried to log in',
      );
      throw accountBlocked();
    }

    await this.loginAttempts.reset(email, client.ipAddress);
    const session = await this.transactions.run((tx) => this.startSession(tx, user.id, client));
    this.logger.info(
      { securityEvent: 'auth.login', userId: user.id, sessionId: session.sessionId },
      'User logged in',
    );
    return this.issue(user, session);
  }

  /**
   * Ротация refresh token (§23.8): старый токен помечается использованным условным UPDATE,
   * новый получает тот же family_id. Повторное предъявление использованного токена (§23.9) —
   * признак кражи: отзываются вся family и сессия, ответ 401 REFRESH_TOKEN_REUSED.
   */
  async refresh(rawToken: string | undefined): Promise<AuthResult> {
    if (!rawToken || !isRefreshTokenFormat(rawToken)) {
      this.metrics.refreshes.inc({ outcome: 'invalid' });
      throw invalidRefreshToken();
    }
    const tokenHash = hashRefreshToken(rawToken);

    let outcome: RotationOutcome;
    try {
      outcome = await this.transactions.run((tx) => this.rotate(tx, tokenHash));
    } catch (error) {
      if (error instanceof RotationConflictError) {
        this.metrics.refreshes.inc({ outcome: 'invalid' });
        throw invalidRefreshToken();
      }
      throw error;
    }

    switch (outcome.kind) {
      case 'rotated':
        this.metrics.refreshes.inc({ outcome: 'success' });
        return this.issue(outcome.user, outcome.session);
      case 'reused':
        this.metrics.refreshes.inc({ outcome: 'reused' });
        this.metrics.refreshReuseDetected.inc();
        if (outcome.revokedSession) {
          this.metrics.sessionsRevoked.inc({ reason: 'reuse' });
        }
        this.logger.warn(
          { securityEvent: 'auth.refresh_reuse_detected', userId: outcome.userId },
          'Refresh token reuse detected: token family and session revoked',
        );
        throw new ApiException(
          HttpStatus.UNAUTHORIZED,
          ApiErrorCode.REFRESH_TOKEN_REUSED,
          'Refresh token has already been used',
        );
      case 'blocked':
        this.metrics.refreshes.inc({ outcome: 'blocked' });
        if (outcome.revokedSession) {
          this.metrics.sessionsRevoked.inc({ reason: 'blocked' });
        }
        throw accountBlocked();
      case 'invalid':
        this.metrics.refreshes.inc({ outcome: 'invalid' });
        throw invalidRefreshToken();
    }
  }

  /**
   * Выход (§23.12): отзывает сессию refresh token из cookie и её refresh tokens. Access token этой
   * сессии перестаёт действовать сразу: JwtAuthGuard проверяет сессию `sid` на каждом запросе.
   * Идемпотентен.
   */
  async logout(rawToken: string | undefined): Promise<void> {
    if (!rawToken || !isRefreshTokenFormat(rawToken)) {
      return;
    }
    const tokenHash = hashRefreshToken(rawToken);
    const revoked = await this.transactions.run(async (tx) => {
      const stored = await this.sessions.findForRotation(tx, tokenHash);
      return stored ? this.sessions.revokeSession(tx, stored.sessionId) : false;
    });
    if (revoked) {
      this.metrics.sessionsRevoked.inc({ reason: 'logout' });
    }
  }

  /**
   * Выход со всех устройств: отзыв всех активных сессий пользователя и их refresh tokens. Все
   * выданные access tokens пользователя перестают действовать на следующем же запросе.
   */
  async logoutAll(userId: string): Promise<number> {
    const revoked = await this.transactions.run((tx) =>
      this.usersRepository.revokeAllSessions(tx, userId),
    );
    if (revoked > 0) {
      this.metrics.sessionsRevoked.inc({ reason: 'logout_all' }, revoked);
    }
    this.logger.info(
      { securityEvent: 'auth.logout_all', userId, revokedSessions: revoked },
      'All sessions revoked by the user',
    );
    return revoked;
  }

  /** Профиль по sub access token; пользователя больше нет — токен недействителен. */
  async me(userId: string): Promise<UserProfile> {
    const user = await this.users.findById(userId);
    if (!user) {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        ApiErrorCode.INVALID_ACCESS_TOKEN,
        'Access token is invalid',
      );
    }
    return user;
  }

  get refreshTokenTtlDays(): number {
    return this.config.auth.refreshTokenTtlDays;
  }

  private async rotate(tx: TransactionClient, tokenHash: string): Promise<RotationOutcome> {
    const stored = await this.sessions.findForRotation(tx, tokenHash);
    if (!stored) {
      return { kind: 'invalid' };
    }
    if (stored.used) {
      // Отзыв фиксируется (транзакция коммитится), сам запрос получает 401.
      await this.sessions.revokeFamily(tx, stored.familyId);
      const revokedSession = await this.sessions.revokeSession(tx, stored.sessionId);
      return { kind: 'reused', userId: stored.userId, revokedSession };
    }
    if (stored.revoked || stored.expired || stored.sessionRevoked || stored.sessionExpired) {
      return { kind: 'invalid' };
    }
    if (stored.status !== 'ACTIVE') {
      const revokedSession = await this.sessions.revokeSession(tx, stored.sessionId);
      return { kind: 'blocked', userId: stored.userId, revokedSession };
    }

    const ttlDays = this.config.auth.refreshTokenTtlDays;
    const refreshToken = generateRefreshToken();
    const newTokenId = await this.sessions.insertRefreshToken(tx, {
      sessionId: stored.sessionId,
      tokenHash: hashRefreshToken(refreshToken),
      familyId: stored.familyId,
      ttlDays,
    });
    if (!(await this.sessions.markUsed(tx, stored.id, newTokenId))) {
      throw new RotationConflictError('Refresh token was used concurrently');
    }
    await this.sessions.touchSession(tx, stored.sessionId, ttlDays);
    // Роль нового access token — текущая роль из БД (прочитана вместе с токеном).
    return {
      kind: 'rotated',
      user: { id: stored.userId, email: stored.email, role: stored.role },
      session: { sessionId: stored.sessionId, refreshToken },
    };
  }

  private async startSession(
    tx: TransactionClient,
    userId: string,
    client: ClientInfo,
  ): Promise<StartedSession> {
    const ttlDays = this.config.auth.refreshTokenTtlDays;
    const sessionId = await this.sessions.createSession(tx, {
      userId,
      userAgent: client.userAgent,
      ipAddress: client.ipAddress,
      ttlDays,
    });
    const refreshToken = generateRefreshToken();
    await this.sessions.insertRefreshToken(tx, {
      sessionId,
      tokenHash: hashRefreshToken(refreshToken),
      familyId: randomUUID(),
      ttlDays,
    });
    return { sessionId, refreshToken };
  }

  /** Access token привязан к сессии (claim `sid`): её отзыв сразу отзывает и токен. */
  private issue(user: PublicUser, session: StartedSession): AuthResult {
    const access = this.accessTokens.issue({
      id: user.id,
      role: user.role,
      sessionId: session.sessionId,
    });
    return {
      user: { id: user.id, email: user.email, role: user.role },
      accessToken: access.token,
      expiresIn: access.expiresIn,
      refreshToken: session.refreshToken,
    };
  }
}
