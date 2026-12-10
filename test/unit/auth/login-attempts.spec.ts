import { LoginAttemptsService } from '../../../apps/api/src/modules/auth/login-attempts.service';
import { unitConfig } from '../../support/unit';

/** §23.6: временная блокировка входа после серии неудачных попыток. */
describe('LoginAttemptsService', () => {
  const config = unitConfig({ AUTH_LOGIN_MAX_FAILURES: '3', AUTH_LOGIN_LOCKOUT_SECONDS: '60' });
  const email = 'player@example.com';

  it('locks the email after loginMaxFailures failures for loginLockoutSeconds', () => {
    const attempts = new LoginAttemptsService(config);
    const start = 1_000_000;

    expect(attempts.recordFailure(email, start)).toBe(false);
    expect(attempts.recordFailure(email, start + 1)).toBe(false);
    expect(attempts.lockedForSeconds(email, start + 2)).toBe(0);
    expect(attempts.recordFailure(email, start + 2)).toBe(true);

    expect(attempts.lockedForSeconds(email, start + 3)).toBe(60);
    expect(attempts.lockedForSeconds(email, start + 2 + 59_000)).toBe(1);
    expect(attempts.lockedForSeconds(email, start + 2 + 60_000)).toBe(0);
    // Другой email не затронут.
    expect(attempts.lockedForSeconds('other@example.com', start + 3)).toBe(0);
  });

  it('starts a new window after the old one passes', () => {
    const attempts = new LoginAttemptsService(config);

    attempts.recordFailure(email, 0);
    attempts.recordFailure(email, 1);
    // Через окно счёт начинается заново: третья неудача не блокирует.
    expect(attempts.recordFailure(email, 61_000)).toBe(false);
    expect(attempts.lockedForSeconds(email, 61_001)).toBe(0);
  });

  it('resets the counter after a successful login', () => {
    const attempts = new LoginAttemptsService(config);

    attempts.recordFailure(email, 0);
    attempts.recordFailure(email, 1);
    attempts.reset(email);

    expect(attempts.recordFailure(email, 2)).toBe(false);
  });
});
