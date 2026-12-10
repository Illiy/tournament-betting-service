import { ApiProperty } from '@nestjs/swagger';
import { Equals, IsInt, Max, Min } from 'class-validator';

import {
  IsAnyUuid,
  IsIsoTimestamp,
  NormalizeUuid,
} from '../../../common/decorators/validation.decorators';
import type { BetRollbackEvent } from '../interfaces/bet-event.interface';

/**
 * Контракт `bet.rollback` (§5.2). Остальные поля payload, если они есть,
 * отбрасываются: данные для компенсации берутся из ставки, сохранённой при settlement.
 */
export class BetRollbackEventDto implements BetRollbackEvent {
  @ApiProperty({ format: 'uuid', example: '9c31b7e3-56d0-4db6-9a20-6a8bdb9a0021' })
  @NormalizeUuid()
  @IsAnyUuid()
  eventId!: string;

  @ApiProperty({ enum: ['bet.rollback'], example: 'bet.rollback' })
  @Equals('bet.rollback')
  eventType!: 'bet.rollback';

  @ApiProperty({ example: 2, minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  eventVersion!: number;

  @ApiProperty({ example: '2026-12-10T10:05:00.000Z' })
  @IsIsoTimestamp()
  occurredAt!: string;

  @ApiProperty({ format: 'uuid', example: '8c8f1e6a-93f5-4b13-9bb0-0e9d7e2a1b01' })
  @NormalizeUuid()
  @IsAnyUuid()
  betId!: string;

  @ApiProperty({ format: 'uuid', example: '550e8400-e29b-41d4-a716-446655440000' })
  @NormalizeUuid()
  @IsAnyUuid()
  playerId!: string;
}
