import { createHash } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { appConfig } from '../../config/configuration';

/** Предел числа отслеживаемых email: память процесса не растёт без границ при переборе. */
const MAX_TRACKED_KEYS = 10_000;

interface AttemptState {
  failures: number;
  /** Начало окна подсчёта неудач, мс. */
  windowStartedAt: number;
  /** До какого момента вход по email запрещён, мс; 0 — не заблокирован. */
  lockedUntil: number;
}

/**
 * Временная блокировка входа по email после серии неудачных попыток (§23.6).
 *
 * Счётчики — в памяти процесса: у каждого экземпляра API свои, после рестарта сбрасываются.
 * При N экземплярах за балансировщиком атакующий получает до N × loginMaxFailures попыток за
 * окно; общий счётчик (Redis/PostgreSQL) — следующий шаг. От перебора по IP отдельно защищает
 * rate limit. Ключ — SHA-256 email: сами адреса в памяти не лежат.
 */
@Injectable()
export class LoginAttemptsService {
  private readonly attempts = new Map<string, AttemptState>();

  constructor(@Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>) {}

  /** Сколько секунд осталось до снятия блокировки; 0 — вход разрешён. */
  lockedForSeconds(email: string, now = Date.now()): number {
    const state = this.attempts.get(keyOf(email));
    if (!state || state.lockedUntil <= now) {
      return 0;
    }
    return Math.ceil((state.lockedUntil - now) / 1000);
  }

  /** Учитывает неудачу; true — эта неудача включила блокировку. */
  recordFailure(email: string, now = Date.now()): boolean {
    const key = keyOf(email);
    const windowMs = this.config.auth.loginLockoutSeconds * 1000;
    let state = this.attempts.get(key);
    if (!state || now - state.windowStartedAt >= windowMs || state.lockedUntil > 0) {
      if (state && state.lockedUntil > now) {
        return false;
      }
      state = { failures: 0, windowStartedAt: now, lockedUntil: 0 };
    }
    state.failures += 1;
    // Delete + set: ключ становится «свежим», при переполнении вытесняется самый старый.
    this.attempts.delete(key);
    this.attempts.set(key, state);
    this.evictOverflow();
    if (state.failures >= this.config.auth.loginMaxFailures) {
      state.lockedUntil = now + windowMs;
      return true;
    }
    return false;
  }

  /** Успешный вход обнуляет счётчик. */
  reset(email: string): void {
    this.attempts.delete(keyOf(email));
  }

  private evictOverflow(): void {
    while (this.attempts.size > MAX_TRACKED_KEYS) {
      const oldest = this.attempts.keys().next();
      if (oldest.done) {
        return;
      }
      this.attempts.delete(oldest.value);
    }
  }
}

const keyOf = (email: string): string => createHash('sha256').update(email).digest('hex');
