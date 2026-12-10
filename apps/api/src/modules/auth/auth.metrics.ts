import { Injectable, Module } from '@nestjs/common';
import { Counter } from '@prometheus-io/client';

import { MetricsService } from '../../infrastructure/metrics/metrics.service';

/** Причины неудачного входа: label reason (ограниченный набор, без email/IP, §23.13). */
export const LOGIN_FAILURE_REASONS = ['invalid_credentials', 'blocked', 'locked'] as const;
export type LoginFailureReason = (typeof LOGIN_FAILURE_REASONS)[number];

/** Исход refresh: label outcome. */
export const REFRESH_OUTCOMES = ['success', 'invalid', 'reused', 'blocked'] as const;
export type RefreshOutcome = (typeof REFRESH_OUTCOMES)[number];

/** Почему отозваны сессии: label reason. */
export const SESSION_REVOKE_REASONS = ['logout', 'logout_all', 'reuse', 'blocked'] as const;
export type SessionRevokeReason = (typeof SESSION_REVOKE_REASONS)[number];

/**
 * Почему отклонён подписанный access token при проверке сессии в БД (§23.12): label reason.
 * unknown_session — сессии `sid` нет или она чужая.
 */
export const ACCESS_DENIAL_REASONS = [
  'unknown_session',
  'session_revoked',
  'session_expired',
  'account_blocked',
  'role_changed',
] as const;
export type AccessDenialReason = (typeof ACCESS_DENIAL_REASONS)[number];

/** Какой endpoint упёрся в rate limit: label endpoint. */
export const RATE_LIMITED_ENDPOINTS = ['register', 'login', 'refresh', 'dev_tools'] as const;
export type RateLimitedEndpoint = (typeof RATE_LIMITED_ENDPOINTS)[number];

/**
 * Метрики IAM (§23.13) в registry приложения. Labels только с ограниченным набором значений:
 * userId, email, IP, sessionId и tokenId в labels не попадают.
 */
@Injectable()
export class AuthMetrics {
  readonly loginAttempts: Counter;
  readonly loginFailures: Counter<'reason'>;
  readonly refreshes: Counter<'outcome'>;
  readonly refreshReuseDetected: Counter;
  readonly sessionsRevoked: Counter<'reason'>;
  readonly rateLimitHits: Counter<'endpoint'>;
  readonly accessDenied: Counter<'reason'>;

  constructor(metrics: MetricsService) {
    const registers = [metrics.registry];
    this.loginAttempts = new Counter({
      name: 'auth_login_attempts_total',
      help: 'Login attempts',
      registers,
    });
    this.loginFailures = new Counter({
      name: 'auth_login_failures_total',
      help: 'Failed login attempts by reason',
      labelNames: ['reason'] as const,
      registers,
    });
    this.refreshes = new Counter({
      name: 'auth_refresh_total',
      help: 'Refresh token requests by outcome',
      labelNames: ['outcome'] as const,
      registers,
    });
    this.refreshReuseDetected = new Counter({
      name: 'auth_refresh_reuse_detected_total',
      help: 'Reuse of an already rotated refresh token: the token family was revoked',
      registers,
    });
    this.sessionsRevoked = new Counter({
      name: 'auth_sessions_revoked_total',
      help: 'Revoked user sessions by reason',
      labelNames: ['reason'] as const,
      registers,
    });
    this.rateLimitHits = new Counter({
      name: 'auth_rate_limit_hits_total',
      help: 'Requests rejected by the rate limit',
      labelNames: ['endpoint'] as const,
      registers,
    });
    this.accessDenied = new Counter({
      name: 'auth_access_denied_total',
      help: 'Signed access tokens rejected by the session check (revoked or expired session, blocked user, changed role)',
      labelNames: ['reason'] as const,
      registers,
    });

    // Серии существуют с нулём с момента старта: rate() и алерты видят их до первого события.
    this.loginAttempts.inc(0);
    this.refreshReuseDetected.inc(0);
    for (const reason of LOGIN_FAILURE_REASONS) {
      this.loginFailures.inc({ reason }, 0);
    }
    for (const outcome of REFRESH_OUTCOMES) {
      this.refreshes.inc({ outcome }, 0);
    }
    for (const reason of SESSION_REVOKE_REASONS) {
      this.sessionsRevoked.inc({ reason }, 0);
    }
    for (const endpoint of RATE_LIMITED_ENDPOINTS) {
      this.rateLimitHits.inc({ endpoint }, 0);
    }
    for (const reason of ACCESS_DENIAL_REASONS) {
      this.accessDenied.inc({ reason }, 0);
    }
  }
}

/** Один экземпляр AuthMetrics на приложение: его используют AuthModule, UsersModule и dev-tools. */
@Module({
  providers: [AuthMetrics],
  exports: [AuthMetrics],
})
export class AuthMetricsModule {}
