import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

import { USER_ROLES, USER_STATUSES, type UserRole, type UserStatus } from '../user.types';

export const STATUS_CHANGE_REASON_MAX_LENGTH = 500;

const trimString = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Тело блокировки/разблокировки: причина обязательна (§23.11, §31.2). */
export class UserStatusChangeDto {
  @ApiProperty({
    description: 'Причина действия; попадает в admin_audit_log',
    minLength: 1,
    maxLength: STATUS_CHANGE_REASON_MAX_LENGTH,
    example: 'Suspicious activity',
  })
  @Transform(trimString)
  @IsString()
  @IsNotEmpty()
  @MaxLength(STATUS_CHANGE_REASON_MAX_LENGTH)
  reason!: string;
}

export class AdminUserDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'player@example.com' })
  email!: string;

  @ApiProperty({ enum: USER_ROLES })
  role!: UserRole;

  @ApiProperty({ enum: USER_STATUSES })
  status!: UserStatus;

  @ApiProperty({ example: '2026-12-10T12:00:00.000Z' })
  createdAt!: string;
}

export class UserStatusChangeResponseDto {
  @ApiProperty({ type: AdminUserDto })
  user!: AdminUserDto;

  @ApiProperty({ description: 'false — статус уже был таким (повторный запрос)' })
  changed!: boolean;

  @ApiProperty({ description: 'Сколько активных сессий отозвано' })
  revokedSessions!: number;
}
