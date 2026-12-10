import { randomUUID } from 'node:crypto';

import type { INestApplicationContext } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import type request from 'supertest';
import type { Response } from 'supertest';

import {
  appConfig,
  configModuleOptions,
  loadAppConfig,
} from '../../apps/api/src/config/configuration';
import { DatabaseModule } from '../../apps/api/src/infrastructure/database/database.module';
import { PrismaService } from '../../apps/api/src/infrastructure/database/prisma.service';
import { LoggerModule } from '../../apps/api/src/infrastructure/logger/logger.module';
import { MetricsModule } from '../../apps/api/src/infrastructure/metrics/metrics.module';
import { MetricsServer } from '../../apps/api/src/infrastructure/metrics/metrics.server';
import { AuditModule } from '../../apps/api/src/modules/audit/audit.module';
import { AccessTokenService } from '../../apps/api/src/modules/auth/access-token.service';
import { AuthModule } from '../../apps/api/src/modules/auth/auth.module';
import { AuthService } from '../../apps/api/src/modules/auth/auth.service';
import type { AuthResponseDto } from '../../apps/api/src/modules/auth/dto/auth-response.dto';
import { UsersModule } from '../../apps/api/src/modules/users/users.module';
import { UsersService } from '../../apps/api/src/modules/users/users.service';
import type { UserRole } from '../../apps/api/src/modules/users/user.types';
import type { ProviderOverride } from './integration';
import { capturedLogs, type LogCapture, logCaptureModule } from './log-capture';
import { scrapeMetrics } from './metrics';

/** Пароль тестовых пользователей: от 12 символов (§23.9). */
export const TEST_PASSWORD = 'correct horse battery staple';

/** Заголовок, без которого refresh и logout отклоняются (CSRF, §23.8). */
export const CSRF_HEADERS: Readonly<Record<string, string>> = { 'X-CSRF-Protection': '1' };

/** Имя refresh cookie по умолчанию (AUTH_COOKIE_NAME). */
export const REFRESH_COOKIE = 'refresh_token';

/** Агент supertest (E2eApp.http). */
export type HttpAgent = ReturnType<typeof request>;

export function uniqueEmail(prefix = 'player'): string {
  return `${prefix}-${randomUUID()}@example.com`;
}

export interface HttpSession {
  userId: string;
  email: string;
  password: string;
  accessToken: string;
  /** Значение refresh cookie (сам токен), для заголовка Cookie следующего запроса. */
  refreshToken: string;
  response: Response;
}

/** Строка `name=value` refresh cookie из Set-Cookie ответа; undefined — cookie не ставилась. */
export function refreshCookieOf(response: Response, name = REFRESH_COOKIE): string | undefined {
  const header = response.headers['set-cookie'] as string[] | string | undefined;
  const cookies = Array.isArray(header) ? header : header === undefined ? [] : [header];
  const cookie = cookies.find((value) => value.startsWith(`${name}=`));
  const token = cookie?.slice(name.length + 1).split(';')[0];
  return token === undefined || token === '' ? undefined : token;
}

function sessionOf(response: Response, email: string, password: string): HttpSession {
  const body = response.body as AuthResponseDto;
  const refreshToken = refreshCookieOf(response);
  if (!refreshToken) {
    throw new Error(`Expected a refresh cookie, got status ${response.status}`);
  }
  return {
    userId: body.user.id,
    email,
    password,
    accessToken: body.accessToken,
    refreshToken,
    response,
  };
}

/**
 * Регистрация игрока через HTTP: POST /api/v1/auth/register (ожидается 201). `headers` —
 * дополнительные заголовки запроса (например, X-Forwarded-For клиента за прокси).
 */
export async function registerViaHttp(
  http: HttpAgent,
  options: { email?: string; password?: string; headers?: Record<string, string> } = {},
): Promise<HttpSession> {
  const email = options.email ?? uniqueEmail();
  const password = options.password ?? TEST_PASSWORD;
  const response = await http
    .post('/api/v1/auth/register')
    .set(options.headers ?? {})
    .send({ email, password });
  if (response.status !== 201) {
    throw new Error(`POST /api/v1/auth/register returned ${response.status}`);
  }
  return sessionOf(response, email, password);
}

/** Вход через HTTP: POST /api/v1/auth/login (ожидается 200). */
export async function loginViaHttp(
  http: HttpAgent,
  email: string,
  password = TEST_PASSWORD,
): Promise<HttpSession> {
  const response = await http.post('/api/v1/auth/login').send({ email, password });
  if (response.status !== 200) {
    throw new Error(`POST /api/v1/auth/login returned ${response.status}`);
  }
  return sessionOf(response, email, password);
}

/** POST /api/v1/auth/refresh с refresh cookie и CSRF-заголовком. */
export function refreshViaHttp(http: HttpAgent, refreshToken: string): request.Test {
  return http
    .post('/api/v1/auth/refresh')
    .set(CSRF_HEADERS)
    .set('Cookie', `${REFRESH_COOKIE}=${refreshToken}`);
}

/** Сессия, созданная тестом без HTTP: строка auth_sessions и access token с её `sid`. */
export interface TestAccessSession {
  sessionId: string;
  accessToken: string;
}

/**
 * Сессия без HTTP (§23.12): строка auth_sessions, как при входе, и access token с её `sid`,
 * выпущенный тем же AccessTokenService, что и у API (секрет, iss, aud). JwtAuthGuard проверяет
 * сессию и пользователя в БД на каждом запросе, поэтому пользователь с этим id должен
 * существовать. Роль токена по умолчанию — текущая роль пользователя в БД; другая роль даёт
 * токен с устаревшей ролью (API ответит 403 ROLE_CHANGED).
 */
export async function createAccessSession(
  app: INestApplicationContext,
  userId: string,
  role?: UserRole,
): Promise<TestAccessSession> {
  const rows = await app.get(PrismaService).$queryRaw<
    Array<{ session_id: string; role: UserRole }>
  >`
    WITH session AS (
      INSERT INTO auth_sessions (user_id, expires_at)
      SELECT id, NOW() + interval '1 day' FROM users WHERE id = ${userId}::uuid
      RETURNING id, user_id
    )
    SELECT session.id::text AS session_id, users.role::text AS role
    FROM session
    JOIN users ON users.id = session.user_id
  `;
  const row = rows[0];
  if (!row) {
    throw new Error(`User ${userId} does not exist: create it before issuing an access token`);
  }
  const { token } = app
    .get(AccessTokenService)
    .issue({ id: userId, role: role ?? row.role, sessionId: row.session_id });
  return { sessionId: row.session_id, accessToken: token };
}

/**
 * Access token без HTTP: новая сессия пользователя (см. createAccessSession) и её токен.
 * Асинхронный: без строки auth_sessions токен API не примет.
 */
export async function accessTokenFor(
  app: INestApplicationContext,
  userId: string,
  role?: UserRole,
): Promise<string> {
  return (await createAccessSession(app, userId, role)).accessToken;
}

/** Сервисы IAM на реальном PostgreSQL без HTTP и RabbitMQ (integration-тесты). */
export class IamContext {
  constructor(
    readonly moduleRef: TestingModule,
    readonly logs: LogCapture,
  ) {}

  get prisma(): PrismaService {
    return this.moduleRef.get(PrismaService);
  }

  get auth(): AuthService {
    return this.moduleRef.get(AuthService);
  }

  get users(): UsersService {
    return this.moduleRef.get(UsersService);
  }

  get<T>(type: new (...args: never[]) => T): T {
    return this.moduleRef.get(type);
  }

  async metrics(): Promise<string> {
    const port = this.moduleRef.get(MetricsServer).port;
    if (port === undefined) {
      throw new Error('Metrics server is not listening');
    }
    return scrapeMetrics(port);
  }

  async close(): Promise<void> {
    await this.moduleRef.close();
  }
}

export async function createIamContext(
  options: { env?: Record<string, string>; overrides?: ProviderOverride[] } = {},
): Promise<IamContext> {
  let builder = Test.createTestingModule({
    imports: [
      ConfigModule.forRoot(configModuleOptions()),
      logCaptureModule(capturedLogs),
      LoggerModule.forRoot(),
      MetricsModule,
      DatabaseModule,
      AuditModule,
      UsersModule,
      AuthModule,
    ],
  });
  if (options.env) {
    builder = builder
      .overrideProvider(appConfig.KEY)
      .useValue(loadAppConfig({ ...process.env, ...options.env }));
  }
  for (const override of options.overrides ?? []) {
    builder =
      'useClass' in override
        ? builder.overrideProvider(override.provide).useClass(override.useClass)
        : builder.overrideProvider(override.provide).useValue(override.useValue);
  }
  const moduleRef = await builder.compile();
  await moduleRef.init();
  return new IamContext(moduleRef, capturedLogs);
}
