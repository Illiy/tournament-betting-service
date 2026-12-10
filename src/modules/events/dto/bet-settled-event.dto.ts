import { ApiProperty } from '@nestjs/swagger';
import { Equals, IsInt, IsString, Matches, Max, Min } from 'class-validator';

import {
  IsAnyUuid,
  IsIsoTimestamp,
  IsMoneyAmount,
  IsPositiveMoneyAmount,
  NormalizeUuid,
} from '../../../common/decorators/validation.decorators';
import type { BetSettledEvent } from '../interfaces/bet-event.interface';

/** Контракт `bet.settled` (§5.1). Поддерживаемость валюты проверяется по конфигурации курсов. */
export class BetSettledEventDto implements BetSettledEvent {
  @ApiProperty({ format: 'uuid', example: 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e' })
  @NormalizeUuid()
  @IsAnyUuid()
  eventId!: string;

  @ApiProperty({ enum: ['bet.settled'], example: 'bet.settled' })
  @Equals('bet.settled')
  eventType!: 'bet.settled';

  @ApiProperty({ example: 1, minimum: 1 })
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  eventVersion!: number;

  @ApiProperty({ example: '2026-12-10T10:00:01.000Z' })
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

  @ApiProperty({ example: 'EUR', pattern: '^[A-Z]{3}$' })
  @IsString()
  @Matches(/^[A-Z]{3}$/, { message: 'currency must be a 3-letter uppercase code' })
  currency!: string;

  @ApiProperty({ example: '50.00', description: 'Положительная десятичная строка' })
  @IsPositiveMoneyAmount()
  stake!: string;

  @ApiProperty({ example: '120.50', description: 'Неотрицательная десятичная строка' })
  @IsMoneyAmount()
  winAmount!: string;

  @ApiProperty({ example: '2026-12-10T10:00:00.000Z' })
  @IsIsoTimestamp()
  settledAt!: string;
}
