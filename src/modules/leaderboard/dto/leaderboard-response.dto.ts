import { ApiProperty } from '@nestjs/swagger';

export class LeaderboardEntryDto {
  @ApiProperty({ example: 1, description: 'Позиция: 1 — первое место' })
  rank!: number;

  @ApiProperty({ format: 'uuid', example: '550e8400-e29b-41d4-a716-446655440001' })
  playerId!: string;

  @ApiProperty({ example: '15240.500000', description: 'Очки строкой, 6 знаков после точки' })
  score!: string;
}

export class CurrentPlayerDto {
  @ApiProperty({ format: 'uuid', example: '550e8400-e29b-41d4-a716-446655440000' })
  playerId!: string;

  @ApiProperty({ example: 124 })
  rank!: number;

  @ApiProperty({ example: '1200.000000' })
  score!: string;
}

export class LeaderboardResponseDto {
  @ApiProperty({
    type: [LeaderboardEntryDto],
    description: 'Не более 100 игроков: по убыванию очков, при равенстве — по возрастанию UUID',
  })
  top!: LeaderboardEntryDto[];

  @ApiProperty({
    type: CurrentPlayerDto,
    nullable: true,
    description: 'Игрок из X-Player-Id; null, если у него нет записи в рейтинге',
  })
  currentPlayer!: CurrentPlayerDto | null;
}

export class ErrorResponseDto {
  @ApiProperty({ example: 400 })
  statusCode!: number;

  @ApiProperty({ example: 'Bad Request' })
  error!: string;

  @ApiProperty({ example: 'X-Player-Id header must be a UUID' })
  message!: string;

  @ApiProperty({ example: 'f0c8b7c2-1a52-4bd8-9c2b-7d3e3b8a1c55' })
  requestId!: string;
}
