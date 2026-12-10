import { type ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';

import { eventually, sleep } from '../../support/wait';

interface LogLine {
  level?: string;
  message?: string;
  port?: number;
  [key: string]: unknown;
}

interface HeartbeatState {
  status: 'waiting' | 'ok' | 'lost';
  lastHeartbeatAt: string | null;
  silentForSeconds: number;
  timeoutSeconds: number;
}

const SERVER = join(__dirname, '../../../infrastructure/docker/alert-receiver/server.mjs');
const TIMEOUT_SECONDS = 0.6;

const watchdog = (status: 'firing' | 'resolved'): string =>
  JSON.stringify({
    receiver: 'heartbeat',
    status,
    alerts: [{ status, labels: { alertname: 'Watchdog', severity: 'none' } }],
  });

/**
 * Демонстрационный получатель уведомлений (infrastructure/docker/alert-receiver/server.mjs) — настоящий
 * процесс: уведомления, сердцебиение Watchdog и dead man's switch (DEC-030).
 */
describe('alert-receiver', () => {
  let child: ChildProcess;
  let logs: LogLine[];
  let baseUrl: string;

  const messages = (): string[] => logs.map((line) => line.message ?? '');
  const heartbeat = async (): Promise<HeartbeatState> =>
    (await (await fetch(`${baseUrl}/heartbeat`)).json()) as HeartbeatState;
  const post = (path: string, body: string): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });

  beforeEach(async () => {
    logs = [];
    child = spawn(process.execPath, [SERVER], {
      env: {
        PATH: process.env.PATH,
        PORT: '0',
        HEARTBEAT_TIMEOUT_SECONDS: String(TIMEOUT_SECONDS),
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let buffered = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines.filter(Boolean)) {
        logs.push(JSON.parse(line) as LogLine);
      }
    });
    const listening = await eventually(() => {
      const line = logs.find((entry) => entry.message === 'Alert receiver listening');
      if (!line) {
        throw new Error('alert-receiver has not started');
      }
      return line;
    });
    baseUrl = `http://127.0.0.1:${String(listening.port)}`;
  });

  afterEach(async () => {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
  });

  it('raises the alarm once when the heartbeat stops and clears it when it returns', async () => {
    expect((await heartbeat()).status).toBe('waiting');

    expect((await post('/heartbeat', watchdog('firing'))).status).toBe(200);
    expect(await heartbeat()).toMatchObject({ status: 'ok', timeoutSeconds: TIMEOUT_SECONDS });
    expect(messages()).toContain('Alerting pipeline heartbeat received');

    await eventually(async () => expect((await heartbeat()).status).toBe('lost'), {
      timeoutMs: 5_000,
    });
    // Тревога записывается один раз, а не на каждой проверке.
    await sleep(TIMEOUT_SECONDS * 1000);
    const lost = logs.filter((line) => line.message === 'Alerting pipeline heartbeat lost');
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ level: 'error', timeoutSeconds: TIMEOUT_SECONDS });
    expect(lost[0]?.lastHeartbeatAt).toEqual(expect.any(String));

    await post('/heartbeat', watchdog('firing'));
    expect((await heartbeat()).status).toBe('ok');
    expect(messages()).toContain('Alerting pipeline heartbeat restored');
  });

  it('treats a pipeline that never sent a heartbeat as lost', async () => {
    await eventually(async () => expect((await heartbeat()).status).toBe('lost'), {
      timeoutMs: 5_000,
    });
    expect(logs.find((line) => line.message === 'Alerting pipeline heartbeat lost')).toMatchObject({
      level: 'error',
      lastHeartbeatAt: null,
    });
  });

  it('does not count a resolved Watchdog as a heartbeat', async () => {
    await post('/heartbeat', watchdog('resolved'));

    expect((await heartbeat()).status).toBe('waiting');
    expect(messages()).not.toContain('Alerting pipeline heartbeat received');
  });

  it('logs and keeps alert notifications, and rejects a malformed body', async () => {
    const notification = {
      receiver: 'critical-notifications',
      status: 'firing',
      alerts: [
        {
          status: 'firing',
          labels: { alertname: 'PostgresDown', severity: 'critical' },
          annotations: { summary: 'PostgreSQL is unavailable' },
        },
      ],
    };

    expect((await post('/alerts', JSON.stringify(notification))).status).toBe(200);
    expect((await post('/alerts', '{not json')).status).toBe(400);

    const history = (await (await fetch(`${baseUrl}/alerts`)).json()) as unknown[];
    expect(history).toEqual([
      expect.objectContaining({
        receiver: 'critical-notifications',
        alertname: 'PostgresDown',
        severity: 'critical',
        summary: 'PostgreSQL is unavailable',
      }),
    ]);
    expect(logs).toContainEqual(
      expect.objectContaining({
        message: 'Alert notification received',
        alertname: 'PostgresDown',
      }),
    );
  });

  it('stops on SIGTERM with exit code 0', async () => {
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');

    expect(await exited).toBe(0);
  });
});
