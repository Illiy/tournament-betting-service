import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequestId } from '../../common/decorators/request-id.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ApiErrorResponseDto } from '../../common/filters/api-exception';
import type { AuthenticatedUser } from '../../common/guards/authenticated-user';
import { JsonObjectPipe } from '../../common/pipes/json-object.pipe';
import { UuidParamPipe } from '../../common/pipes/uuid-param.pipe';
import { RateLimit, RateLimitGuard } from '../auth/rate-limit';
import type { BetRecord, DiagnosticRecord, LedgerRecord, UserRecord } from './dev-tools.repository';
import { DevToolsService, type EventDetails } from './dev-tools.service';
import {
  BatchPublishDto,
  BatchPublishResultDto,
  BetsQueryDto,
  EventsQueryDto,
  LedgerQueryDto,
  PublishResultDto,
  UsersQueryDto,
} from './dto/dev-tools.dto';

const RAW_EVENT_BODY = {
  description: 'Payload события как есть (JSON-объект): Producer его не валидирует',
  schema: { type: 'object', additionalProperties: true },
};

/**
 * Developer Console API (§24.4, §31.2): только ADMIN и только при DEV_TOOLS_ENABLED=true
 * (иначе 404). SQL-редактора нет: фиксированные запросы с пагинацией, без хешей и секретов.
 */
@ApiTags('Dev tools')
@ApiBearerAuth()
@Controller({ path: 'dev-tools', version: '1' })
@Roles('ADMIN')
@RateLimit('dev_tools')
@UseGuards(RateLimitGuard)
@ApiUnauthorizedResponse({ type: ApiErrorResponseDto })
@ApiForbiddenResponse({ type: ApiErrorResponseDto, description: 'Роль не ADMIN' })
@ApiTooManyRequestsResponse({ type: ApiErrorResponseDto, description: 'RATE_LIMITED' })
export class DevToolsController {
  constructor(private readonly devTools: DevToolsService) {}

  @Post('events/settled')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Опубликовать bet.settled (ответ — статус публикации, не обработки)' })
  @ApiBody(RAW_EVENT_BODY)
  @ApiOkResponse({ type: PublishResultDto })
  publishSettled(
    @Body(JsonObjectPipe) payload: Record<string, unknown>,
    @CurrentUser() user: AuthenticatedUser,
    @RequestId() requestId: string | undefined,
  ): Promise<PublishResultDto> {
    return this.devTools.publish('bet.settled', payload, { userId: user.id, requestId });
  }

  @Post('events/rollback')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Опубликовать bet.rollback (ответ — статус публикации, не обработки)' })
  @ApiBody(RAW_EVENT_BODY)
  @ApiOkResponse({ type: PublishResultDto })
  publishRollback(
    @Body(JsonObjectPipe) payload: Record<string, unknown>,
    @CurrentUser() user: AuthenticatedUser,
    @RequestId() requestId: string | undefined,
  ): Promise<PublishResultDto> {
    return this.devTools.publish('bet.rollback', payload, { userId: user.id, requestId });
  }

  @Post('events/batch')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Опубликовать пачку событий по очереди (не больше DEV_TOOLS_BATCH_MAX)',
  })
  @ApiOkResponse({ type: BatchPublishResultDto })
  publishBatch(
    @Body() body: BatchPublishDto,
    @CurrentUser() user: AuthenticatedUser,
    @RequestId() requestId: string | undefined,
  ): Promise<BatchPublishResultDto> {
    return this.devTools.publishBatch(body.events, { userId: user.id, requestId });
  }

  @Get('events')
  @ApiOperation({ summary: 'Диагностика событий (новые первыми)' })
  listEvents(@Query() query: EventsQueryDto): Promise<DiagnosticRecord[]> {
    return this.devTools.listEvents(query);
  }

  @Get('events/:eventId')
  @ApiOperation({
    summary: 'Событие: стадии диагностики, processed_events и проводки score_ledger',
  })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto, description: 'EVENT_NOT_FOUND' })
  eventDetails(@Param('eventId', UuidParamPipe) eventId: string): Promise<EventDetails> {
    return this.devTools.eventDetails(eventId);
  }

  @Get('bets')
  @ApiOperation({ summary: 'Ставки (фильтр по игроку и статусу)' })
  listBets(@Query() query: BetsQueryDto): Promise<BetRecord[]> {
    return this.devTools.listBets(query);
  }

  @Get('players/:playerId/ledger')
  @ApiOperation({ summary: 'Проводки score_ledger игрока (новые первыми)' })
  @ApiNotFoundResponse({ type: ApiErrorResponseDto, description: 'USER_NOT_FOUND' })
  playerLedger(
    @Param('playerId', UuidParamPipe) playerId: string,
    @Query() query: LedgerQueryDto,
  ): Promise<LedgerRecord[]> {
    return this.devTools.playerLedger(playerId, query);
  }

  @Get('users')
  @ApiOperation({ summary: 'Пользователи (без хешей паролей)' })
  listUsers(@Query() query: UsersQueryDto): Promise<UserRecord[]> {
    return this.devTools.listUsers(query);
  }
}
