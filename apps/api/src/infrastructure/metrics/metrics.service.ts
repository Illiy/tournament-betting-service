import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';

import { ErrorCode } from '../../common/exceptions/error-codes';

/**
 * Метрики приложения (§22.3, §22.4).
 *
 * Labels только с ограниченным набором значений: тип события, код ошибки, HTTP-статус.
 * playerId, betId, eventId в labels не попадают (high cardinality).
 */
/** Два типа событий: имена операций транзакций обработки событий. */
const EVENT_TYPE_LABELS = ['bet.settled', 'bet.rollback'] as const;

/**
 * Тип события не определён: routing key сообщения — не тип события (например, сообщение
 * опубликовано в bet.events.queue в обход exchange). Такие сообщения тоже учитываются.
 */
export const UNKNOWN_EVENT_TYPE = 'unknown';

/** Значения label event_type метрик событий: ограниченная cardinality (§22.3). */
export const EVENT_METRIC_TYPE_LABELS = [...EVENT_TYPE_LABELS, UNKNOWN_EVENT_TYPE] as const;
export type EventTypeLabel = (typeof EVENT_METRIC_TYPE_LABELS)[number];

/** Чем закончилась обработка сообщения: label outcome метрики bet_event_processing_duration_seconds. */
export const PROCESSING_OUTCOMES = [
  'processed',
  'duplicate',
  'retry',
  'dead_lettered',
  'requeued',
] as const;
export type ProcessingOutcome = (typeof PROCESSING_OUTCOMES)[number];

/** Чем закончилась транзакция: label outcome метрики database_transaction_duration_seconds. */
const TRANSACTION_OUTCOMES = ['commit', 'rollback'] as const;

/** Операции транзакций: обработка двух типов событий и чтение рейтинга. */
export const LEADERBOARD_OPERATION = 'leaderboard';

/**
 * HTTP-статусы, которые отдаёт Leaderboard API: успех, ошибка запроса, нет или неверный
 * access token (401), X-Player-Id не совпадает с токеном (403 PLAYER_ID_MISMATCH), сбой
 * сервиса и недоступная база (AllExceptionsFilter). Их серии существуют с момента старта.
 */
const LEADERBOARD_STATUS_CODES = ['200', '400', '401', '403', '500', '503'] as const;

/** Коды сбоев транзакции чтения рейтинга: только инфраструктура, бизнес-ошибок там нет. */
const LEADERBOARD_TRANSACTION_ERROR_CODES = [
  ErrorCode.DATABASE_UNAVAILABLE,
  ErrorCode.DATABASE_TIMEOUT,
  ErrorCode.DATABASE_TRANSACTION_FAILED,
  ErrorCode.DATABASE_CONSTRAINT_VIOLATION,
  ErrorCode.UNEXPECTED_ERROR,
] as const;

/** Ошибки RabbitMQ, которые видит приложение: label kind метрики rabbitmq_errors_total. */
export const RABBITMQ_ERROR_KINDS = [
  'connection_lost',
  'connect_failed',
  'channel_error',
  'publish_failed',
  // Брокер вернул публикацию: нет очереди для routing key (mandatory, DEC-038).
  'publish_unroutable',
  'ack_failed',
  // Брокер отменил подписку consumer'а: очередь удалена или недоступна (DEC-039).
  'consumer_cancelled',
] as const;
export type RabbitMQErrorKind = (typeof RABBITMQ_ERROR_KINDS)[number];

/** Источник необработанной ошибки: label source метрики app_unhandled_errors_total. */
const UNHANDLED_ERROR_SOURCES = ['http', 'consumer', 'process'] as const;

/** Причина паузы consumers: label reason метрики app_consumers_paused (DEC-037). */
export const CONSUMER_PAUSE_REASONS = ['database', 'publisher'] as const;
export type ConsumerPauseReason = (typeof CONSUMER_PAUSE_REASONS)[number];

@Injectable()
export class MetricsService {
  /** Свой registry на экземпляр приложения: тесты поднимают несколько приложений в одном процессе. */
  readonly registry = new Registry();

  readonly betEventsReceived = new Counter({
    name: 'bet_events_received_total',
    help: 'Bet events received from RabbitMQ',
    labelNames: ['event_type'] as const,
    registers: [this.registry],
  });

  readonly betEventsProcessed = new Counter({
    name: 'bet_events_processed_total',
    help: 'Bet events whose business effect was committed to PostgreSQL',
    labelNames: ['event_type'] as const,
    registers: [this.registry],
  });

  readonly betEventsFailed = new Counter({
    name: 'bet_events_failed_total',
    help: 'Bet event processing failures',
    labelNames: ['event_type', 'error_code'] as const,
    registers: [this.registry],
  });

  readonly betEventsDuplicate = new Counter({
    name: 'bet_events_duplicate_total',
    help: 'Redelivered bet events whose eventId was already processed',
    labelNames: ['event_type'] as const,
    registers: [this.registry],
  });

  readonly betEventProcessingDuration = new Histogram({
    name: 'bet_event_processing_duration_seconds',
    help: 'Time from receiving a bet event to ACK/NACK',
    labelNames: ['event_type', 'outcome'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  readonly betEventRetries = new Counter({
    name: 'bet_event_retry_total',
    help: 'Bet events sent to a delayed retry queue (bet.retry.<delay>.queue)',
    labelNames: ['event_type', 'error_code'] as const,
    registers: [this.registry],
  });

  readonly betEventDeadLettered = new Counter({
    name: 'bet_event_dlq_total',
    help: 'Bet events sent to a dead-letter queue (bet.settled.dlq, bet.rollback.dlq)',
    labelNames: ['event_type', 'error_code'] as const,
    registers: [this.registry],
  });

  readonly settlementScore = new Counter({
    name: 'bet_settlement_score_total',
    help: 'Points credited by committed settlements',
    registers: [this.registry],
  });

  readonly rollbackScore = new Counter({
    name: 'bet_rollback_score_total',
    help: 'Points debited by committed rollbacks',
    registers: [this.registry],
  });

  readonly leaderboardRequests = new Counter({
    name: 'leaderboard_request_total',
    help: 'Leaderboard API requests',
    labelNames: ['status_code'] as const,
    registers: [this.registry],
  });

  readonly leaderboardRequestDuration = new Histogram({
    name: 'leaderboard_request_duration_seconds',
    help: 'Leaderboard API response time',
    labelNames: ['status_code'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  readonly leaderboardRequestErrors = new Counter({
    name: 'leaderboard_request_errors_total',
    help: 'Leaderboard API requests that ended with a 4xx or 5xx status',
    labelNames: ['status_code'] as const,
    registers: [this.registry],
  });

  readonly databaseTransactionDuration = new Histogram({
    name: 'database_transaction_duration_seconds',
    help: 'Duration of PostgreSQL transactions',
    labelNames: ['operation', 'outcome'] as const,
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  readonly databaseTransactionFailures = new Counter({
    name: 'database_transaction_failures_total',
    help: 'PostgreSQL transactions that were rolled back because of an error',
    labelNames: ['operation', 'error_code'] as const,
    registers: [this.registry],
  });

  readonly databaseConnectionErrors = new Counter({
    name: 'database_connection_errors_total',
    help: 'PostgreSQL connection errors reported by the pool: dropped or failed connections',
    registers: [this.registry],
  });

  readonly rabbitmqErrors = new Counter({
    name: 'rabbitmq_errors_total',
    help: 'RabbitMQ errors seen by the application',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });

  readonly httpRequestsInFlight = new Gauge({
    name: 'http_requests_in_flight',
    help: 'HTTP requests currently being processed',
    registers: [this.registry],
  });

  readonly unhandledErrors = new Counter({
    name: 'app_unhandled_errors_total',
    help: 'Errors that were not handled by business code',
    labelNames: ['source'] as const,
    registers: [this.registry],
  });

  readonly shutdownInProgress = new Gauge({
    name: 'app_shutdown_in_progress',
    help: '1 while graceful shutdown is running',
    registers: [this.registry],
  });

  readonly consumersPaused = new Gauge({
    name: 'app_consumers_paused',
    help: '1 while consumers are paused for the given reason (database or publisher unavailable)',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  readonly ready = new Gauge({
    name: 'app_ready',
    help: '1 when GET /health/ready reports the application as ready',
    registers: [this.registry],
  });

  readonly dependencyUp = new Gauge({
    name: 'app_dependency_up',
    help: 'Dependency availability as seen by the application (1 = up)',
    labelNames: ['dependency'] as const,
    registers: [this.registry],
  });

  readonly databasePoolConnections = new Gauge({
    name: 'database_pool_connections',
    help: 'PostgreSQL connection pools (events, api): total, idle and waiting clients',
    labelNames: ['pool', 'state'] as const,
    registers: [this.registry],
  });

  readonly databasePoolMaxConnections = new Gauge({
    name: 'database_pool_max_connections',
    help: 'Configured size of each PostgreSQL connection pool (events, api)',
    labelNames: ['pool'] as const,
    registers: [this.registry],
  });

  private readonly scrapeHooks: Array<() => Promise<void> | void> = [];

  constructor() {
    // CPU, память, heap, event loop lag и т. д. (§22.4 Node.js).
    collectDefaultMetrics({ register: this.registry });

    // Серии с известными значениями labels существуют с нулём с момента старта:
    // rate() и алерты видят их до первого события, панели не показывают «No data».
    for (const eventType of EVENT_METRIC_TYPE_LABELS) {
      this.betEventsReceived.inc({ event_type: eventType }, 0);
      this.betEventsProcessed.inc({ event_type: eventType }, 0);
      this.betEventsDuplicate.inc({ event_type: eventType }, 0);
    }
    this.settlementScore.inc(0);
    this.rollbackScore.inc(0);
    this.databaseConnectionErrors.inc(0);
    for (const kind of RABBITMQ_ERROR_KINDS) {
      this.rabbitmqErrors.inc({ kind }, 0);
    }
    for (const source of UNHANDLED_ERROR_SOURCES) {
      this.unhandledErrors.inc({ source }, 0);
    }
    for (const reason of CONSUMER_PAUSE_REASONS) {
      this.consumersPaused.set({ reason }, 0);
    }
    // Счётчики с кодом ошибки — тоже с нуля для каждого известного кода: алерт DLQMessagesDetected
    // считает increase() и иначе не увидел бы первое сообщение после старта (DEC-030).
    for (const eventType of EVENT_METRIC_TYPE_LABELS) {
      for (const errorCode of Object.values(ErrorCode)) {
        const labels = { event_type: eventType, error_code: errorCode };
        this.betEventsFailed.inc(labels, 0);
        this.betEventRetries.inc(labels, 0);
        this.betEventDeadLettered.inc(labels, 0);
      }
    }

    // Гистограммы тоже: если серия появляется сразу с ненулевыми bucket'ами, rate() по ним
    // экстраполируется по-разному и histogram_quantile получает немонотонные bucket'ы.
    for (const eventType of EVENT_METRIC_TYPE_LABELS) {
      for (const outcome of PROCESSING_OUTCOMES) {
        this.betEventProcessingDuration.zero({ event_type: eventType, outcome });
      }
    }
    // Имя операции транзакции совпадает с типом события (TransactionRunner.run).
    for (const operation of [...EVENT_TYPE_LABELS, LEADERBOARD_OPERATION]) {
      for (const outcome of TRANSACTION_OUTCOMES) {
        this.databaseTransactionDuration.zero({ operation, outcome });
      }
    }
    // Сбои транзакций: в транзакции события возможен любой код, в чтении рейтинга — только
    // инфраструктурный.
    for (const operation of EVENT_TYPE_LABELS) {
      for (const errorCode of Object.values(ErrorCode)) {
        this.databaseTransactionFailures.inc({ operation, error_code: errorCode }, 0);
      }
    }
    for (const errorCode of LEADERBOARD_TRANSACTION_ERROR_CODES) {
      this.databaseTransactionFailures.inc(
        { operation: LEADERBOARD_OPERATION, error_code: errorCode },
        0,
      );
    }

    // Leaderboard API: доля 5xx в HighApiErrorRate видит и первую ошибку после старта,
    // панели запросов и ошибок показывают ноль, а не «No data».
    for (const statusCode of LEADERBOARD_STATUS_CODES) {
      this.leaderboardRequests.inc({ status_code: statusCode }, 0);
      this.leaderboardRequestDuration.zero({ status_code: statusCode });
      if (Number(statusCode) >= 400) {
        this.leaderboardRequestErrors.inc({ status_code: statusCode }, 0);
      }
    }
  }

  /**
   * Хук, который обновляет gauge перед каждым чтением /metrics
   * (состояние пула соединений, доступность зависимостей).
   */
  onScrape(hook: () => Promise<void> | void): void {
    this.scrapeHooks.push(hook);
  }

  async render(): Promise<string> {
    // Сбой одного хука не должен ломать выдачу остальных метрик.
    await Promise.allSettled(this.scrapeHooks.map(async (hook) => hook()));
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }
}
