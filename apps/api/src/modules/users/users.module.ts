import { Module } from '@nestjs/common';

import { AuditModule } from '../audit/audit.module';
import { AuthMetricsModule } from '../auth/auth.metrics';
import { AdminUsersController } from './admin-users.controller';
import { IamTransactions } from './iam-transactions.service';
import { UsersRepository } from './users.repository';
import { UsersService } from './users.service';

/** Пользователи и их администрирование (§23.3, §23.11). */
@Module({
  imports: [AuditModule, AuthMetricsModule],
  controllers: [AdminUsersController],
  providers: [UsersRepository, UsersService, IamTransactions],
  exports: [UsersRepository, UsersService, IamTransactions],
})
export class UsersModule {}

/** Без HTTP-контроллеров: для CLI (create-admin) и тестов сервисного уровня. */
@Module({
  imports: [AuditModule, AuthMetricsModule],
  providers: [UsersRepository, UsersService, IamTransactions],
  exports: [UsersRepository, UsersService, IamTransactions],
})
export class UsersCoreModule {}
