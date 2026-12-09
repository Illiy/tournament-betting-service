// Демонстрационный получатель уведомлений Alertmanager (§22.7).
// Принимает webhook и пишет каждый алерт отдельной JSON-строкой в stdout:
//   docker compose logs -f alert-receiver
// GET /alerts возвращает последние полученные уведомления (для ручной проверки и тестов).
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8080);
const MAX_BODY_BYTES = 1024 * 1024;
const HISTORY_SIZE = 200;
const history = [];

function log(entry) {
  process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
}

const server = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/alerts') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(history));
    return;
  }
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200).end('ok');
    return;
  }
  if (request.method !== 'POST' || request.url !== '/alerts') {
    response.writeHead(404).end();
    return;
  }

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
      log({ message: 'Alert notification received', ...entry });
    }
    response.writeHead(200).end();
  });
});

server.listen(PORT, () => log({ message: 'Alert receiver listening', port: PORT }));

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
