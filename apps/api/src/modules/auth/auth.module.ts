import { Module } from '@nestjs/common';

import { CsrfGuard } from '../../common/guards/csrf.guard';
import { UsersModule } from '../users/users.module';
import { AccessSessionVerifier } from './access-session.verifier';
import { AccessTokenService } from './access-token.service';
import { AuthController } from './auth.controller';
import { AuthMetricsModule } from './auth.metrics';
import { AuthService } from './auth.service';
import { LoginAttemptsService } from './login-attempts.service';
import { PasswordHasher } from './password-hasher.service';
import { RateLimitModule } from './rate-limit';
import { SessionsRepository } from './sessions.repository';

/**
 * Аутентификация (§23.5–23.12). Экспортирует AccessTokenService и AccessSessionVerifier (для
 * глобального JwtAuthGuard) и PasswordHasher (CLI create-admin).
 */
@Module({
  imports: [UsersModule, AuthMetricsModule, RateLimitModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    AccessTokenService,
    AccessSessionVerifier,
    PasswordHasher,
    LoginAttemptsService,
    SessionsRepository,
    CsrfGuard,
  ],
  exports: [AuthService, AccessTokenService, AccessSessionVerifier, PasswordHasher],
})
export class AuthModule {}

/** Только выпуск/проверка токенов и хеширование: для CLI и тестов без HTTP-контроллеров. */
@Module({
  providers: [AccessTokenService, PasswordHasher],
  exports: [AccessTokenService, PasswordHasher],
})
export class AuthCoreModule {}
