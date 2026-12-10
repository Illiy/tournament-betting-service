import { Writable } from 'node:stream';

import { type DynamicModule, Module } from '@nestjs/common';

import { LOG_DESTINATION } from '../../apps/api/src/infrastructure/logger/logger.module';

/** Запись лога Pino после JSON.parse. */
export type LogRecord = Record<string, unknown> & { level?: string; message?: string };

/**
 * Логи приложения в памяти: тесты проверяют их так же, как их увидел бы сборщик логов.
 * Сырые строки сохраняются, чтобы проверять отсутствие секретов во всём выводе.
 */
export class LogCapture {
  readonly raw: string[] = [];
  readonly records: LogRecord[] = [];
  private pending = '';

  readonly stream = new Writable({
    write: (chunk: Buffer | string, _encoding, callback) => {
      this.pending += chunk.toString();
      let newline = this.pending.indexOf('\n');
      while (newline >= 0) {
        const line = this.pending.slice(0, newline).trim();
        this.pending = this.pending.slice(newline + 1);
        if (line) {
          this.raw.push(line);
          this.records.push(JSON.parse(line) as LogRecord);
        }
        newline = this.pending.indexOf('\n');
      }
      callback();
    },
  });

  where(fields: Partial<LogRecord>): LogRecord[] {
    return this.records.filter((record) =>
      Object.entries(fields).every(([key, value]) => record[key] === value),
    );
  }

  withMessage(message: string, fields: Partial<LogRecord> = {}): LogRecord[] {
    return this.where({ ...fields, message });
  }

  clear(): void {
    this.raw.length = 0;
    this.records.length = 0;
  }
}

/**
 * Общий приёмник логов файла тестов. nestjs-pino создаёт корневой логгер один раз
 * на процесс — в Jest один раз на файл тестов — с потоком первого поднятого модуля.
 * Поэтому все приложения и контексты одного файла пишут в один и тот же приёмник;
 * тесты очищают его через clear() перед проверкой логов.
 */
export const capturedLogs = new LogCapture();

@Module({})
class LogCaptureModule {}

/** Глобальный провайдер LOG_DESTINATION: LoggerModule пишет логи в поток LogCapture. */
export function logCaptureModule(capture: LogCapture = capturedLogs): DynamicModule {
  return {
    module: LogCaptureModule,
    global: true,
    providers: [{ provide: LOG_DESTINATION, useValue: capture.stream }],
    exports: [LOG_DESTINATION],
  };
}
