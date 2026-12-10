import { ApiProperty } from '@nestjs/swagger';
import { Equals, IsInt, IsString, Matches, Max, Min, ValidateIf } from 'class-validator';

import {
  IsAnyUuid,
  IsIsoTimestamp,
  NormalizeUuid,
} from '../../../common/decorators/validation.decorators';
import { type BetSettledEvent, MAX_INT32 } from '../interfaces/bet-event.interface';
import {
  FitsAmountRange,
  IsDecimalString,
  IsNonNegativeDecimal,
  IsPositiveDecimal,
} from '../validation/decimal-amount';

/**
 * Контракт `bet.settled` (§5.1, §26.2). Здесь проверяется формат кода валюты; поддерживается
 * ли она, решает snapshot курсов на settledAt (§28.3), а scale сумм — правила валюты (§25.5)
 * уже после проверки структуры.
 *
 * `winAmount` — чистый выигрыш (net winnings) без возвращённой ставки: при stake 50.00 и общей
 * выплате 120.50 Producer передаёт winAmount 70.50. Ставка без чистого выигрыша — "0".
 */
export class BetSettledEventDto implements BetSettledEvent {
  @ApiProperty({ format: 'uuid', example: 'f11a2d1a-6e8f-4d6c-a6c4-9c52b6d45d1e' })
  @NormalizeUuid()
  @IsAnyUuid()
  eventId!: string;

  @ApiProperty({ enum: ['bet.settled'], example: 'bet.settled' })
  @Equals('bet.settled')
  eventType!: 'bet.settled';

  @ApiProperty({
    example: 1,
    nullable: true,
    description: 'Версия JSON-схемы: поддерживается только 1. null — исходный формат задания',
  })
  @ValidateIf((event: BetSettledEventDto) => event.schemaVersion !== null)
  @IsInt()
  @Min(1)
  @Max(MAX_INT32)
  schemaVersion!: number | null;

  @ApiProperty({
    example: 1,
    minimum: 1,
    description: 'Порядковый номер события ставки: settlement — 1, следующий rollback — 2',
  })
  @IsInt()
  @Min(1)
  @Max(MAX_INT32)
  betVersion!: number;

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

  @ApiProperty({
    example: '50.00',
    description: 'Ставка: десятичная строка строго больше нуля; scale — не больше, чем у валюты',
  })
  @IsDecimalString()
  @IsPositiveDecimal()
  @FitsAmountRange()
  stake!: string;

  @ApiProperty({
    example: '70.50',
    description:
      'Чистый выигрыш (net winnings) без возвращённой ставки: при stake "50.00" и общей выплате ' +
      '(gross payout) "120.50" передаётся "70.50". Без чистого выигрыша — "0". Десятичная строка >= 0',
  })
  @IsDecimalString()
  @IsNonNegativeDecimal()
  @FitsAmountRange()
  winAmount!: string;

  @ApiProperty({
    example: '2026-12-10T10:00:00.000Z',
    description: 'Момент расчёта ставки: по нему выбирается snapshot курса (§28.3)',
  })
  @IsIsoTimestamp()
  settledAt!: string;
}
