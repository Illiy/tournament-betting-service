import { ApiProperty } from '@nestjs/swagger';

import { USER_ROLES, USER_STATUSES, type UserRole, type UserStatus } from '../../users/user.types';

export class AuthUserDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'player@example.com' })
  email!: string;

  @ApiProperty({ enum: USER_ROLES })
  role!: UserRole;
}

/**
 * Ответ register/login/refresh (§23.7). Refresh token — только в HttpOnly cookie, в теле его нет.
 */
export class AuthResponseDto {
  @ApiProperty({ type: AuthUserDto })
  user!: AuthUserDto;

  @ApiProperty({ description: 'Access token (JWT HS256) для заголовка Authorization: Bearer' })
  accessToken!: string;

  @ApiProperty({ description: 'Время жизни access token, секунды', example: 900 })
  expiresIn!: number;
}

export class MeResponseDto extends AuthUserDto {
  @ApiProperty({ enum: USER_STATUSES })
  status!: UserStatus;

  @ApiProperty({ example: '2026-12-10T12:00:00.000Z' })
  createdAt!: string;
}
