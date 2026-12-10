import { createHash, randomBytes } from 'node:crypto';

/** Энтропия refresh token: 32 случайных байта (256 бит), base64url — 43 символа (§23.7). */
const REFRESH_TOKEN_BYTES = 32;
const REFRESH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Случайный opaque refresh token. Клиент получает его только в cookie, в БД — только hash. */
export function generateRefreshToken(): string {
  return randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
}

/**
 * SHA-256 hex: для высокоэнтропийного случайного токена парольный hash не нужен (§23.7).
 * Формат совпадает с CHECK chk_refresh_tokens_token_hash.
 */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Строка похожа на выданный сервисом токен; иначе в БД искать нечего. */
export function isRefreshTokenFormat(value: unknown): value is string {
  return typeof value === 'string' && REFRESH_TOKEN_PATTERN.test(value);
}
