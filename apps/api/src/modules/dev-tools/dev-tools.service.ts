import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

import { isAnyUuid } from '../../common/decorators/validation.decorators';
import {
  ApiErrorCode,
  ApiException,
  validationException,
} from '../../common/filters/api-exception';
import { appConfig } from '../../config/configuration';
import { AuditAction, AuditService } from '../audit/audit.service';
import { BetEventProducer } from '../events/producers/bet-event.producer';
import { UsersRepository } from '../users/users.repository';
import type { UserProfile } from '../users/user.types';
import {
  type BetRecord,
  type DiagnosticRecord,
  DevToolsRepository,
  type LedgerRecord,
  type ProcessedEventRecord,
  type UserRecord,
} from './dev-tools.repository';
import {
  type BatchPublishResultDto,
  type BetsQueryDto,
  DEV_TOOLS_PAGE_DEFAULT,
  type DevToolsRoutingKey,
  type EventsQueryDto,
  type LedgerQueryDto,
  type PublishResultDto,
  type UsersQueryDto,
} from './dto/dev-tools.dto';

/** Кто и в каком запросе выполняет действие: для аудита и корреляции. */
export interface DevToolsActor {
  userId: string;
  requestId?: string;
}

export interface EventDetails {
  eventId: string;
  diagnostics: DiagnosticRecord[];
  processed: ProcessedEventRecord | null;
  ledger: LedgerRecord[];
}

/**
 * Developer Console API (§24.4): публикация событий через тот же Producer, что и CLI, и чтение
 * диагностики. Ответ публикации — статус брокера, не результат обработки (§29.2). Каждая
 * публикация записывается в admin_audit_log; payload в журнал не попадает.
 */
@Injectable()
export class DevToolsService {
  constructor(
    private readonly producer: BetEventProducer,
    private readonly repository: DevToolsRepository,
    private readonly users: UsersRepository,
    private readonly audit: AuditService,
    @Inject(appConfig.KEY) private readonly config: ConfigType<typeof appConfig>,
    @InjectPinoLogger(DevToolsService.name) private readonly logger: PinoLogger,
  ) {}

  async publish(
    routingKey: DevToolsRoutingKey,
    payload: Record<string, unknown>,
    actor: DevToolsActor,
  ): Promise<PublishResultDto> {
    const admin = await this.activeAdmin(actor.userId);
    const result = await this.publishOne(routingKey, payload, actor);
    await this.audit.record({
      actorId: admin.id,
      actor: admin.email,
      action: AuditAction.DEV_TOOLS_PUBLISH,
      target: `event:${result.eventId}`,
      requestId: actor.requestId,
      details: {
        routingKey,
        status: result.status,
        eventId: result.eventId,
        betId: uuidOrNull(payload.betId),
      },
    });
    return result;
  }

  async publishBatch(
    events: ReadonlyArray<{ type: DevToolsRoutingKey; payload: Record<string, unknown> }>,
    actor: DevToolsActor,
  ): Promise<BatchPublishResultDto> {
    const max = this.config.devTools.batchMax;
    if (events.length > max) {
      throw validationException(
        [{ field: 'events', reason: 'ARRAY_MAX_SIZE' }],
        `events must contain no more than ${max} elements`,
      );
    }
    const admin = await this.activeAdmin(actor.userId);

    // По очереди: так сохраняется порядок событий одной ставки (§27.3).
    const results: PublishResultDto[] = [];
    for (const event of events) {
      results.push(await this.publishOne(event.type, event.payload, actor));
    }
    const summary = {
      total: results.length,
      accepted: results.filter((result) => result.status === 'PUBLISH_ACCEPTED').length,
      failed: results.filter((result) => result.status === 'PUBLISH_FAILED').length,
      unroutable: results.filter((result) => result.status === 'UNROUTABLE').length,
    };
    await this.audit.record({
      actorId: admin.id,
      actor: admin.email,
      action: AuditAction.DEV_TOOLS_PUBLISH_BATCH,
      target: `events:${results.length}`,
      requestId: actor.requestId,
      details: summary,
    });
    return { ...summary, results };
  }

  listEvents(query: EventsQueryDto): Promise<DiagnosticRecord[]> {
    return this.repository.diagnostics({
      eventId: query.eventId,
      betId: query.betId,
      limit: query.limit ?? DEV_TOOLS_PAGE_DEFAULT,
    });
  }

  async eventDetails(eventId: string): Promise<EventDetails> {
    const [diagnostics, processed, ledger] = await Promise.all([
      this.repository.diagnostics({ eventId, limit: 100 }),
      this.repository.processedEvent(eventId),
      this.repository.ledgerByEvent(eventId),
    ]);
    if (diagnostics.length === 0 && !processed && ledger.length === 0) {
      throw new ApiException(HttpStatus.NOT_FOUND, ApiErrorCode.EVENT_NOT_FOUND, 'Event not found');
    }
    return { eventId, diagnostics, processed, ledger };
  }

  listBets(query: BetsQueryDto): Promise<BetRecord[]> {
    return this.repository.bets({
      playerId: query.playerId,
      status: query.status,
      limit: query.limit ?? DEV_TOOLS_PAGE_DEFAULT,
      offset: query.offset ?? 0,
    });
  }

  async playerLedger(playerId: string, query: LedgerQueryDto): Promise<LedgerRecord[]> {
    if (!(await this.repository.userExists(playerId))) {
      throw new ApiException(HttpStatus.NOT_FOUND, ApiErrorCode.USER_NOT_FOUND, 'User not found');
    }
    return this.repository.ledgerByPlayer(playerId, {
      limit: query.limit ?? DEV_TOOLS_PAGE_DEFAULT,
      offset: query.offset ?? 0,
    });
  }

  listUsers(query: UsersQueryDto): Promise<UserRecord[]> {
    return this.repository.users({
      role: query.role,
      status: query.status,
      search: query.search,
      limit: query.limit ?? DEV_TOOLS_PAGE_DEFAULT,
      offset: query.offset ?? 0,
    });
  }

  private async publishOne(
    routingKey: DevToolsRoutingKey,
    payload: Record<string, unknown>,
    actor: DevToolsActor,
  ): Promise<PublishResultDto> {
    // correlationId — X-Request-Id запроса, если это UUID; иначе Producer возьмёт eventId.
    const correlationId =
      actor.requestId && isAnyUuid(actor.requestId) ? actor.requestId.toLowerCase() : undefined;
    const result = await this.producer.publishRaw(routingKey, payload, { correlationId });
    if (result.status !== 'PUBLISH_ACCEPTED') {
      this.logger.warn(
        { routingKey, eventId: result.eventId, status: result.status, requestId: actor.requestId },
        'Dev-tools event was not published',
      );
    }
    return {
      routingKey,
      status: result.status,
      eventId: result.eventId,
      correlationId: result.correlationId,
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  }

  /** Токен администратора действует до exp: роль и статус перепроверяются по базе (§23.11). */
  private async activeAdmin(userId: string): Promise<UserProfile> {
    const user = await this.users.findById(userId);
    if (!user || user.role !== 'ADMIN' || user.status !== 'ACTIVE') {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        ApiErrorCode.FORBIDDEN,
        'Insufficient permissions',
      );
    }
    return user;
  }
}

const uuidOrNull = (value: unknown): string | null =>
  isAnyUuid(value) ? value.toLowerCase() : null;
