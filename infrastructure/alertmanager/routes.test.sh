#!/bin/sh
# Проверка маршрутизации уведомлений (§22.7): какой receiver получит алерт с данными labels.
# Severity у каждого случая — та же, что у правила в infrastructure/prometheus/alerts.yml.
# Запуск: pnpm test:alert-routing (внутри образа prom/alertmanager, команда amtool).
set -eu

CONFIG=/etc/alertmanager/alertmanager.yml

route() {
  expected="$1"
  shift
  amtool config routes test --config.file="$CONFIG" --verify.receivers="$expected" "$@" >/dev/null
  echo "ok: $* -> $expected"
}

# Critical — немедленное уведомление.
route critical-notifications alertname=ApplicationDown severity=critical service=tournament-betting component=api
route critical-notifications alertname=ApplicationDown severity=critical service=tournament-betting component=worker
route critical-notifications alertname=PostgresDown severity=critical service=tournament-betting
route critical-notifications alertname=RabbitMQDown severity=critical service=tournament-betting
route critical-notifications alertname=ConsumerUnavailable severity=critical service=tournament-betting
route critical-notifications alertname=DatabasePoolExhausted severity=critical service=tournament-betting
route critical-notifications alertname=QueueBacklogHigh severity=critical service=tournament-betting queue=bet.events.queue

# Warning — рабочий канал.
route warning-notifications alertname=QueueBacklogHigh severity=warning service=tournament-betting queue=bet.events.queue
route warning-notifications alertname=DLQMessagesDetected severity=warning service=tournament-betting event_type=bet.settled error_code=VALIDATION_FAILED
route warning-notifications alertname=PostgresExporterDown severity=warning service=tournament-betting
route warning-notifications alertname=EventProcessingLatencyHigh severity=warning service=tournament-betting
route warning-notifications alertname=DatabaseDeadlocksDetected severity=warning service=tournament-betting
route warning-notifications alertname=HighApiLatency severity=warning service=tournament-betting

# Мета-алерты мониторинга: по своей severity, как остальные.
route critical-notifications alertname=PrometheusRuleEvaluationFailures severity=critical service=tournament-betting
route critical-notifications alertname=PrometheusNotificationsFailing severity=critical service=tournament-betting
route critical-notifications alertname=AlertmanagerNotificationsFailing severity=critical service=tournament-betting integration=webhook
route warning-notifications alertname=PrometheusRuleEvaluationsMissed severity=warning service=tournament-betting
route warning-notifications alertname=MonitoringConfigReloadFailed severity=warning service=tournament-betting job=prometheus
route warning-notifications alertname=MonitoringTargetDown severity=warning service=tournament-betting job=alertmanager

# Сердцебиение Watchdog — только в dead man's switch, не в каналы уведомлений.
route heartbeat alertname=Watchdog severity=none service=tournament-betting

# Info — только мониторинг, без push. Синтетический набор labels проверяет, что любой новый
# info-алерт тоже не начнёт слать уведомления.
route dashboard-only alertname=DLQNotEmpty severity=info service=tournament-betting
route dashboard-only alertname=InfoOnly severity=info service=tournament-betting

# Алерт без severity не теряется: уходит в канал по умолчанию.
route warning-notifications alertname=Unclassified service=tournament-betting
