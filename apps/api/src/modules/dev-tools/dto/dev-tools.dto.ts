import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { IsAnyUuid } from '../../../common/decorators/validation.decorators';
import { USER_ROLES, USER_STATUSES } from '../../users/user.types';

export const DEV_TOOLS_PAGE_MAX = 100;
export const DEV_TOOLS_PAGE_DEFAULT = 50;
export const DEV_TOOLS_OFFSET_MAX = 10_000;
export const BET_STATUSES = ['PENDING', 'SETTLED', 'ROLLED_BACK'] as const;
export const EVENT_ROUTING_KEYS = ['bet.settled', 'bet.rollback'] as const;
export type DevToolsRoutingKey = (typeof EVENT_ROUTING_KEYS)[number];

/** Целое из строки запроса: только цифры, без неявных преобразований ('1e2', ' 5', '0x10'). */
const toInteger = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' && /^\d{1,6}$/.test(value) ? Number(value) : value;

const toLower = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.toLowerCase() : value;

class PageQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: DEV_TOOLS_PAGE_MAX, default: DEV_TOOLS_PAGE_DEFAULT })
  @IsOptional()
  @Transform(toInteger)
  @IsInt()
  @Min(1)
  @Max(DEV_TOOLS_PAGE_MAX)
  limit?: number;

  @ApiPropertyOptional({ minimum: 0, maximum: DEV_TOOLS_OFFSET_MAX, default: 0 })
  @IsOptional()
  @Transform(toInteger)
  @IsInt()
  @Min(0)
  @Max(DEV_TOOLS_OFFSET_MAX)
  offset?: number;
}

export class EventsQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @Transform(toLower)
  @IsAnyUuid()
  eventId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @Transform(toLower)
  @IsAnyUuid()
  betId?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: DEV_TOOLS_PAGE_MAX, default: DEV_TOOLS_PAGE_DEFAULT })
  @IsOptional()
  @Transform(toInteger)
  @IsInt()
  @Min(1)
  @Max(DEV_TOOLS_PAGE_MAX)
  limit?: number;
}

export class BetsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @Transform(toLower)
  @IsAnyUuid()
  playerId?: string;

  @ApiPropertyOptional({ enum: BET_STATUSES })
  @IsOptional()
  @IsIn(BET_STATUSES)
  status?: (typeof BET_STATUSES)[number];
}

export class LedgerQueryDto extends PageQueryDto {}

export class UsersQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: USER_ROLES })
  @IsOptional()
  @IsIn(USER_ROLES)
  role?: (typeof USER_ROLES)[number];

  @ApiPropertyOptional({ enum: USER_STATUSES })
  @IsOptional()
  @IsIn(USER_STATUSES)
  status?: (typeof USER_STATUSES)[number];

  @ApiPropertyOptional({ description: 'Подстрока email', maxLength: 320 })
  @IsOptional()
  @IsString()
  @MaxLength(320)
  search?: string;
}

export class BatchEventDto {
  @ApiProperty({ enum: EVENT_ROUTING_KEYS })
  @IsIn(EVENT_ROUTING_KEYS)
  type!: DevToolsRoutingKey;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: 'Payload события как есть: Producer его не валидирует (проверка DLQ)',
  })
  // Payload передаётся без преобразований class-transformer: как его прислал клиент.
  @Transform(({ obj }: { obj: Record<string, unknown> }) => obj.payload)
  @IsObject()
  payload!: Record<string, unknown>;
}

export class BatchPublishDto {
  @ApiProperty({ type: [BatchEventDto], description: 'Не больше DEV_TOOLS_BATCH_MAX событий' })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => BatchEventDto)
  events!: BatchEventDto[];
}

export class PublishResultDto {
  @ApiProperty({ enum: EVENT_ROUTING_KEYS })
  routingKey!: DevToolsRoutingKey;

  @ApiProperty({
    enum: ['PUBLISH_ACCEPTED', 'PUBLISH_FAILED', 'UNROUTABLE'],
    description: 'Статус публикации (не обработки): итог обработки — в диагностике события',
  })
  status!: string;

  @ApiProperty({ format: 'uuid' })
  eventId!: string;

  @ApiProperty()
  correlationId!: string;

  @ApiPropertyOptional({ description: 'Причина отказа публикации' })
  error?: string;
}

export class BatchPublishResultDto {
  @ApiProperty()
  total!: number;

  @ApiProperty()
  accepted!: number;

  @ApiProperty()
  failed!: number;

  @ApiProperty()
  unroutable!: number;

  @ApiProperty({ type: [PublishResultDto] })
  results!: PublishResultDto[];
}
