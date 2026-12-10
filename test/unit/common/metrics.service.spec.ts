import { MetricsService } from '../../../apps/api/src/infrastructure/metrics/metrics.service';
import { metricValue } from '../../support/metrics';

/** Имена серий приложения: стандартные метрики Node.js и process_* не входят. */
function applicationSeries(output: string): string[] {
  return output
    .split('\n')
    .filter((line) => line && !line.startsWith('#') && !/^(nodejs|process)_/.test(line));
}

/** §22.3: обязательные метрики, ограниченная cardinality, серии с нулём с момента старта. */
describe('MetricsService', () => {
  it('exposes the required application metrics from the start', async () => {
    const output = await new MetricsService().render();

    for (const name of [
      'bet_events_received_total',
      'bet_events_processed_total',
      'bet_events_failed_total',
      'bet_events_duplicate_total',
      'bet_event_processing_duration_seconds',
      'bet_event_retry_total',
      'bet_event_dlq_total',
      'bet_settlement_score_total',
      'bet_rollback_score_total',
      'leaderboard_request_total',
      'leaderboard_request_duration_seconds',
      'leaderboard_request_errors_total',
      'database_transaction_duration_seconds',
      'database_transaction_failures_total',
      'database_connection_errors_total',
      'rabbitmq_errors_total',
      'app_ready',
      'app_dependency_up',
    ]) {
      expect(output).toContain(`# TYPE ${name} `);
    }
  });

  it('starts the known series at zero so rate() and alerts see them before the first event', async () => {
    const output = await new MetricsService().render();

    for (const eventType of ['bet.settled', 'bet.rollback']) {
      expect(metricValue(output, 'bet_events_processed_total', { event_type: eventType })).toBe(0);
      expect(metricValue(output, 'bet_events_duplicate_total', { event_type: eventType })).toBe(0);
      for (const outcome of ['processed', 'duplicate', 'retry', 'dead_lettered', 'requeued']) {
        expect(
          metricValue(output, 'bet_event_processing_duration_seconds_count', {
            event_type: eventType,
            outcome,
          }),
        ).toBe(0);
      }
    }
    for (const kind of [
      'connection_lost',
      'connect_failed',
      'channel_error',
      'publish_failed',
      'ack_failed',
    ]) {
      expect(metricValue(output, 'rabbitmq_errors_total', { kind })).toBe(0);
    }
    expect(metricValue(output, 'database_connection_errors_total')).toBe(0);
    expect(
      metricValue(output, 'database_transaction_duration_seconds_count', {
        operation: 'leaderboard',
        outcome: 'commit',
      }),
    ).toBe(0);
    for (const operation of ['bet.settled', 'bet.rollback']) {
      for (const errorCode of ['DATABASE_UNAVAILABLE', 'PLAYER_MISMATCH', 'UNEXPECTED_ERROR']) {
        expect(
          metricValue(output, 'database_transaction_failures_total', {
            operation,
            error_code: errorCode,
          }),
        ).toBe(0);
      }
    }
    expect(
      metricValue(output, 'database_transaction_failures_total', {
        operation: 'leaderboard',
        error_code: 'DATABASE_TIMEOUT',
      }),
    ).toBe(0);
    // 401 и 403: рейтинг требует access token, X-Player-Id обязан совпадать с ним (§23.10).
    for (const statusCode of ['200', '400', '401', '403', '500', '503']) {
      expect(metricValue(output, 'leaderboard_request_total', { status_code: statusCode })).toBe(0);
      expect(
        metricValue(output, 'leaderboard_request_duration_seconds_count', {
          status_code: statusCode,
        }),
      ).toBe(0);
    }
    for (const statusCode of ['400', '401', '403', '500', '503']) {
      expect(
        metricValue(output, 'leaderboard_request_errors_total', { status_code: statusCode }),
      ).toBe(0);
    }
  });

  // Сообщение, тип которого не определён (routing key не является типом события, тело
  // нечитаемо), тоже считается: метка `unknown`, а не пропуск в метриках.
  it('starts the event series of an unknown event type at zero as well', async () => {
    const output = await new MetricsService().render();

    for (const name of [
      'bet_events_received_total',
      'bet_events_processed_total',
      'bet_events_duplicate_total',
    ]) {
      expect(metricValue(output, name, { event_type: 'unknown' })).toBe(0);
    }
    for (const outcome of ['processed', 'duplicate', 'retry', 'dead_lettered', 'requeued']) {
      expect(
        metricValue(output, 'bet_event_processing_duration_seconds_count', {
          event_type: 'unknown',
          outcome,
        }),
      ).toBe(0);
    }
    // Транзакций у события неизвестного типа нет: серии операции `unknown` не создаются.
    expect(output).not.toContain('operation="unknown"');
  });

  // §29.3: алерт DLQ считает increase() по коду — каждый код новых правил есть с нуля.
  it.each([
    'BET_VERSION_GAP',
    'BET_NOT_FOUND',
    'STALE_BET_VERSION',
    'BET_VERSION_CONFLICT',
    'PLAYER_NOT_FOUND',
    'EVENT_ID_CONFLICT',
    'UNSUPPORTED_SCHEMA_VERSION',
    'DECIMAL_SCALE_EXCEEDED',
    'RATE_SNAPSHOT_NOT_FOUND',
    'MALFORMED_MESSAGE',
  ])('starts the failure, retry and DLQ series of %s at zero', async (errorCode) => {
    const output = await new MetricsService().render();

    for (const eventType of ['bet.settled', 'bet.rollback', 'unknown']) {
      for (const name of [
        'bet_events_failed_total',
        'bet_event_retry_total',
        'bet_event_dlq_total',
      ]) {
        expect(metricValue(output, name, { event_type: eventType, error_code: errorCode })).toBe(0);
      }
    }
  });

  it('does not create series that can never change', async () => {
    const output = await new MetricsService().render();

    // Чтение рейтинга не выполняет бизнес-операций, успешный ответ — не ошибка.
    expect(output).not.toContain(
      'database_transaction_failures_total{operation="leaderboard",error_code="PLAYER_MISMATCH"}',
    );
    expect(output).not.toContain('leaderboard_request_errors_total{status_code="200"}');
  });

  it('uses only bounded labels: no player, bet or event identifiers', async () => {
    const metrics = new MetricsService();
    metrics.betEventsFailed.inc({ event_type: 'bet.settled', error_code: 'VALIDATION_FAILED' });
    metrics.leaderboardRequests.inc({ status_code: '200' });

    const labels = new Set(
      applicationSeries(await metrics.render()).flatMap((line) =>
        [...line.matchAll(/([a-z_]+)="/g)].map((match) => match[1]),
      ),
    );

    expect([...labels].sort()).toEqual(
      [
        'dependency',
        'error_code',
        'event_type',
        'kind',
        'le',
        'operation',
        'outcome',
        'pool',
        'reason',
        'source',
        'state',
        'status_code',
      ].filter((label) => labels.has(label)),
    );
    for (const forbidden of ['player_id', 'bet_id', 'event_id', 'playerId', 'betId', 'eventId']) {
      expect(labels.has(forbidden)).toBe(false);
    }
  });

  it('keeps each application in its own registry', async () => {
    const first = new MetricsService();
    const second = new MetricsService();
    first.betEventsProcessed.inc({ event_type: 'bet.settled' });

    expect(
      metricValue(await first.render(), 'bet_events_processed_total', {
        event_type: 'bet.settled',
      }),
    ).toBe(1);
    expect(
      metricValue(await second.render(), 'bet_events_processed_total', {
        event_type: 'bet.settled',
      }),
    ).toBe(0);
  });

  it('refreshes gauges before each scrape and survives a failing hook', async () => {
    const metrics = new MetricsService();
    metrics.onScrape(() => {
      throw new Error('pool is gone');
    });
    metrics.onScrape(() => metrics.ready.set(1));

    expect(metricValue(await metrics.render(), 'app_ready')).toBe(1);
  });
});
