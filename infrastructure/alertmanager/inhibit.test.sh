#!/bin/sh
# Проверка подавления уведомлений (inhibit_rules, §22.7): запускает отдельный Alertmanager с тем же
# конфигом на свободном порту, отправляет ему набор алертов и проверяет, какие из них подавлены.
# amtool config routes test проверяет только маршрутизацию, подавление он не вычисляет.
# Запуск: pnpm test:alert-inhibition (внутри образа prom/alertmanager).
set -eu

CONFIG=/etc/alertmanager/alertmanager.yml
URL=http://127.0.0.1:19093
WORKDIR=$(mktemp -d)

# url_file должен существовать; уведомления никуда не уходят: порт 9 никто не слушает.
printf '%s' 'http://127.0.0.1:9/alerts' > /tmp/alert_webhook_url
printf '%s' 'http://127.0.0.1:9/heartbeat' > /tmp/alert_heartbeat_url

alertmanager --config.file="$CONFIG" --storage.path="$WORKDIR" \
  --web.listen-address=127.0.0.1:19093 --cluster.listen-address= --log.level=error &
ALERTMANAGER_PID=$!
# Каталог удаляется после остановки: при выходе Alertmanager пишет в него снимки.
trap 'kill "$ALERTMANAGER_PID" 2>/dev/null || true; wait "$ALERTMANAGER_PID" 2>/dev/null || true; rm -rf "$WORKDIR"' EXIT

attempt=0
until amtool --alertmanager.url="$URL" config show >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -gt 100 ]; then
    echo "Alertmanager did not start" >&2
    exit 1
  fi
  sleep 0.1
done

add() {
  amtool --alertmanager.url="$URL" alert add "$@" service=tournament-betting >/dev/null
}

# Состояние одного алерта: active или suppressed. Метки должны выбирать ровно один алерт.
# С любым из флагов состояний amtool возвращает только перечисленные, поэтому указаны все.
# Состояние берётся из объекта status (в нём есть inhibitedBy): у алерта может быть
# и своя метка state, например state="waiting" у DatabasePoolExhausted.
state_of() {
  amtool --alertmanager.url="$URL" --output=json alert query \
    --active --inhibited --silenced --unprocessed "$@" |
    tr '{' '\n' | sed -n '/"inhibitedBy"/s/.*"state":"\([a-z]*\)".*/\1/p'
}

# Подавление вычисляется асинхронно после приёма алертов, поэтому проверка повторяется.
expect() {
  expected="$1"
  description="$2"
  shift 2
  attempt=0
  actual=$(state_of "$@")
  while [ "$actual" != "$expected" ] && [ "$attempt" -lt 50 ]; do
    attempt=$((attempt + 1))
    sleep 0.1
    actual=$(state_of "$@")
  done
  if [ "$actual" != "$expected" ]; then
    echo "FAIL: $description: expected $expected, got '${actual}' for $*" >&2
    exit 1
  fi
  echo "ok: $description"
}

# Critical и warning одного алерта о разных объектах: critical глушит только свой warning.
add alertname=EventProcessingErrorsHigh severity=critical event_type=bet.settled
add alertname=EventProcessingErrorsHigh severity=warning event_type=bet.settled
add alertname=EventProcessingErrorsHigh severity=warning event_type=bet.rollback
add alertname=QueueBacklogHigh severity=critical job=rabbitmq instance=rabbitmq:15692 vhost=/ queue=bet.events.queue
add alertname=QueueBacklogHigh severity=warning job=rabbitmq instance=rabbitmq:15692 vhost=/ queue=bet.events.queue
add alertname=QueueBacklogHigh severity=warning job=rabbitmq instance=rabbitmq:15692 vhost=staging queue=bet.events.queue
add alertname=DiskSpaceLow severity=critical job=rabbitmq instance=rabbit-1:15692
add alertname=DiskSpaceLow severity=warning job=rabbitmq instance=rabbit-2:15692

expect suppressed "critical EventProcessingErrorsHigh silences the warning for the same event type" \
  alertname=EventProcessingErrorsHigh severity=warning event_type=bet.settled
expect active "critical EventProcessingErrorsHigh does not silence the warning for another event type" \
  alertname=EventProcessingErrorsHigh severity=warning event_type=bet.rollback
expect active "the critical alert itself stays active" \
  alertname=EventProcessingErrorsHigh severity=critical event_type=bet.settled
expect suppressed "critical QueueBacklogHigh silences the warning for the same queue" \
  alertname=QueueBacklogHigh severity=warning vhost=/ queue=bet.events.queue
expect active "critical QueueBacklogHigh does not silence the warning for a queue in another vhost" \
  alertname=QueueBacklogHigh severity=warning vhost=staging queue=bet.events.queue
expect active "critical DiskSpaceLow on one node does not silence the warning on another" \
  alertname=DiskSpaceLow severity=warning instance=rabbit-2:15692

# Недоступный Worker глушит симптомы обработки событий, но не симптомы API (§4.1).
add alertname=ApplicationDown severity=critical job=tournament-betting instance=worker:9465 component=worker
add alertname=ConsumerUnavailable severity=critical job=rabbitmq queue=bet.events.queue
add alertname=HighApiErrorRate severity=warning
add alertname=DatabasePoolExhausted severity=critical job=tournament-betting instance=api:9464 component=api pool=api state=waiting

expect suppressed "ApplicationDown of the worker silences ConsumerUnavailable" alertname=ConsumerUnavailable
expect active "ApplicationDown of the worker does not silence HighApiErrorRate" alertname=HighApiErrorRate
expect active "ApplicationDown of the worker does not silence the API connection pool" \
  alertname=DatabasePoolExhausted instance=api:9464
expect active "ApplicationDown itself stays active" alertname=ApplicationDown component=worker

# Недоступная зависимость глушит свои следствия, но не посторонние алерты.
add alertname=PostgresDown severity=critical job=postgres instance=postgres-exporter:9187
add alertname=DatabasePoolExhausted severity=critical job=tournament-betting instance=worker:9465 component=worker pool=events state=waiting
add alertname=HighApiLatency severity=warning
add alertname=DLQMessagesDetected severity=warning event_type=bet.settled error_code=VALIDATION_FAILED

expect suppressed "PostgresDown silences DatabasePoolExhausted" alertname=DatabasePoolExhausted instance=worker:9465
expect suppressed "PostgresDown silences HighApiLatency" alertname=HighApiLatency
expect active "PostgresDown does not silence DLQMessagesDetected" alertname=DLQMessagesDetected

# Сердцебиение не глушит ничто.
add alertname=Watchdog severity=none
expect active "Watchdog is never silenced" alertname=Watchdog
