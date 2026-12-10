// Демонстрационный получатель уведомлений Alertmanager (§22.7).
//
// POST /alerts    — уведомления: каждый алерт пишется отдельной JSON-строкой в stdout
//                   (docker compose logs -f alert-receiver);
// GET  /alerts    — последние полученные уведомления (для ручной проверки и тестов);
// POST /heartbeat — сердцебиение Watchdog. Получатель работает как dead man's switch: если
//                   сердцебиения нет дольше HEARTBEAT_TIMEOUT_SECONDS, он один раз пишет в лог
//                   ошибку «Alerting pipeline heartbeat lost», а когда оно вернётся —
//                   «Alerting pipeline heartbeat restored» (DEC-030);
// GET  /heartbeat — состояние сердцебиения: waiting, ok или lost.
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8080);
const HEARTBEAT_TIMEOUT_SECONDS = Number(process.env.HEARTBEAT_TIMEOUT_SECONDS ?? 300);
const MAX_BODY_BYTES = 1024 * 1024;
const HISTORY_SIZE = 200;
const history = [];

function log(entry) {
  process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
}

if (!Number.isFinite(HEARTBEAT_TIMEOUT_SECONDS) || HEARTBEAT_TIMEOUT_SECONDS <= 0) {
  log({ level: 'error', message: 'HEARTBEAT_TIMEOUT_SECONDS must be a positive number' });
  process.exit(1);
}
const HEARTBEAT_TIMEOUT_MS = HEARTBEAT_TIMEOUT_SECONDS * 1000;

// Отсчёт до первого сердцебиения идёт от старта: путь уведомлений, который так и не
// заработал, — тоже потеря сердцебиения.
const startedAt = Date.now();
let lastHeartbeatAt;
let heartbeatLost = false;

function heartbeatState() {
  const silentForMs = Date.now() - (lastHeartbeatAt ?? startedAt);
  return {
    status: heartbeatLost ? 'lost' : lastHeartbeatAt === undefined ? 'waiting' : 'ok',
    lastHeartbeatAt: lastHeartbeatAt === undefined ? null : new Date(lastHeartbeatAt).toISOString(),
    silentForSeconds: Math.round(silentForMs / 1000),
    timeoutSeconds: HEARTBEAT_TIMEOUT_SECONDS,
  };
}

function checkHeartbeat() {
  const state = heartbeatState();
  if (!heartbeatLost && Date.now() - (lastHeartbeatAt ?? startedAt) > HEARTBEAT_TIMEOUT_MS) {
    heartbeatLost = true;
    log({
      level: 'error',
      message: 'Alerting pipeline heartbeat lost',
      lastHeartbeatAt: state.lastHeartbeatAt,
      silentForSeconds: state.silentForSeconds,
      timeoutSeconds: HEARTBEAT_TIMEOUT_SECONDS,
      hint: 'Watchdog notifications stopped: check Prometheus, Alertmanager and the notification channel',
    });
  }
}

function recordHeartbeat() {
  const first = lastHeartbeatAt === undefined;
  const wasLost = heartbeatLost;
  lastHeartbeatAt = Date.now();
  heartbeatLost = false;
  if (wasLost) {
    log({ level: 'info', message: 'Alerting pipeline heartbeat restored' });
  } else if (first) {
    log({ level: 'info', message: 'Alerting pipeline heartbeat received' });
  }
}

function recordAlerts(notification) {
  for (const alert of notification.alerts ?? []) {
    const entry = {
      receiver: notification.receiver,
      status: alert.status,
      alertname: alert.labels?.alertname,
      severity: alert.labels?.severity,
      summary: alert.annotations?.summary,
      description: alert.annotations?.description,
      startsAt: alert.startsAt,
      endsAt: alert.endsAt,
      labels: alert.labels,
    };
    history.push(entry);
    if (history.length > HISTORY_SIZE) {
      history.shift();
    }
    log({ level: 'info', message: 'Alert notification received', ...entry });
  }
}

/** Читает тело webhook Alertmanager (JSON) и передаёт его обработчику. */
function readNotification(request, response, handle) {
  const chunks = [];
  let size = 0;
  request.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      response.writeHead(413).end();
      request.destroy();
      return;
    }
    chunks.push(chunk);
  });
  request.on('end', () => {
    let notification;
    try {
      notification = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      response.writeHead(400).end();
      return;
    }
    handle(notification);
    response.writeHead(200).end();
  });
}

function sendJson(response, value) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

const server = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/alerts') {
    sendJson(response, history);
    return;
  }
  if (request.method === 'GET' && request.url === '/heartbeat') {
    sendJson(response, heartbeatState());
    return;
  }
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200).end('ok');
    return;
  }
  if (request.method === 'POST' && request.url === '/alerts') {
    readNotification(request, response, recordAlerts);
    return;
  }
  if (request.method === 'POST' && request.url === '/heartbeat') {
    // Сердцебиение — только активный Watchdog: «resolved» означает, что Prometheus перестал
    // его присылать.
    readNotification(request, response, (notification) => {
      if (notification.status === 'firing') {
        recordHeartbeat();
      }
    });
    return;
  }
  response.writeHead(404).end();
});

const heartbeatTimer = setInterval(
  checkHeartbeat,
  Math.min(Math.max(HEARTBEAT_TIMEOUT_MS / 5, 100), 10_000),
);
heartbeatTimer.unref();

server.listen(PORT, () =>
  log({
    level: 'info',
    message: 'Alert receiver listening',
    port: server.address().port,
    heartbeatTimeoutSeconds: HEARTBEAT_TIMEOUT_SECONDS,
  }),
);

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
