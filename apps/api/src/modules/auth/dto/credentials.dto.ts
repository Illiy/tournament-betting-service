import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

import {
  EMAIL_MAX_LENGTH,
  normalizeEmail,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '../../users/user.types';

const toNormalizedEmail = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? normalizeEmail(value) : value;

/** Регистрация игрока (§23.5). Роль задать нельзя: лишнее поле → 400 UNKNOWN_FIELD. */
export class RegisterDto {
  @ApiProperty({ example: 'player@example.com', maxLength: EMAIL_MAX_LENGTH })
  @Transform(toNormalizedEmail)
  @IsString()
  @MaxLength(EMAIL_MAX_LENGTH)
  @IsEmail({ allow_display_name: false, require_tld: true })
  email!: string;

  @ApiProperty({
    description: 'Пароль: от 12 до 128 символов',
    minLength: PASSWORD_MIN_LENGTH,
    maxLength: PASSWORD_MAX_LENGTH,
    format: 'password',
  })
  @IsString()
  @MinLength(PASSWORD_MIN_LENGTH)
  @MaxLength(PASSWORD_MAX_LENGTH)
  password!: string;
}

/**
 * Вход (§23.6). Формат email и длина пароля здесь не проверяются: неверные данные получают
 * тот же нейтральный ответ 401, что и неверный пароль.
 */
export class LoginDto {
  @ApiProperty({ example: 'player@example.com', maxLength: EMAIL_MAX_LENGTH })
  @Transform(toNormalizedEmail)
  @IsString()
  @IsNotEmpty()
  @MaxLength(EMAIL_MAX_LENGTH)
  email!: string;

  @ApiProperty({ format: 'password', maxLength: PASSWORD_MAX_LENGTH })
  @IsString()
  @IsNotEmpty()
  @MaxLength(PASSWORD_MAX_LENGTH)
  password!: string;
}
