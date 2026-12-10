import { parseArgs, type ParseArgsConfig } from 'node:util';

import { Global, type INestApplicationContext, Module, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { destination } from 'pino';

import { LOG_LEVELS } from '../../config/validation.schema';
import { LOG_DESTINATION } from '../../infrastructure/logger/logger.module';
import { describeError } from './sanitize.util';

/**
 * Уровень логов CLI-скрипта: `CLI_LOG_LEVEL`, по умолчанию `warn`. `LOG_LEVEL` сервиса на CLI
 * не влияет: в контейнере приложения он равен `info`, и строки лога смешивались бы
 * с результатом в терминале. Вызывается до объявления модуля Nest: ConfigModule.forRoot()
 * читает окружение сразу.
 */
export function useCliLogLevel(env: NodeJS.ProcessEnv = process.env): void {
  const level = env.CLI_LOG_LEVEL ?? 'warn';
  if (!(LOG_LEVELS as readonly string[]).includes(level)) {
    process.stderr.write(`Error: CLI_LOG_LEVEL must be one of: ${LOG_LEVELS.join(', ')}\n`);
    process.exit(1);
  }
  env.LOG_LEVEL = level;
}

/**
 * Логи CLI-скриптов пишутся в stderr: stdout занят результатом (JSON опубликованных
 * событий), который можно передать другой программе. Запись синхронная, чтобы строки
 * лога не терялись при завершении процесса.
 */
@Global()
@Module({
  providers: [{ provide: LOG_DESTINATION, useFactory: () => destination({ dest: 2, sync: true }) }],
  exports: [LOG_DESTINATION],
})
export class CliLogModule {}

/**
 * Запуск CLI-скрипта (scripts/*.ts) в контексте Nest без HTTP-сервера и consumers.
 * Ошибка печатается в stderr, код выхода — 1.
 */
export async function runCli(
  module: Type<unknown>,
  main: (app: INestApplicationContext) => Promise<void>,
): Promise<void> {
  let app: INestApplicationContext | undefined;
  try {
    // Ошибка запуска (например, неверная конфигурация) приходит в catch, а не печатается
    // текстовым логгером Nest с завершением процесса (как в main.ts).
    app = await NestFactory.createApplicationContext(module, {
      bufferLogs: true,
      autoFlushLogs: false,
      abortOnError: false,
    });
    app.useLogger(app.get(Logger));
    app.flushLogs();
    await main(app);
  } catch (error) {
    process.stderr.write(`Error: ${describeError(error).errorMessage}\n`);
    process.exitCode = 1;
  } finally {
    await app?.close().catch(() => undefined);
  }
}

/**
 * Разбор аргументов командной строки CLI-скрипта. Неизвестная опция или опция без значения
 * печатается одной строкой в stderr, как остальные ошибки CLI, и процесс завершается
 * с кодом 1 до подключения к RabbitMQ и PostgreSQL.
 */
export function parseCliArgs<T extends ParseArgsConfig>(
  config: T,
): ReturnType<typeof parseArgs<T>> {
  try {
    const withArgs: T = {
      ...config,
      args: withoutLeadingSeparator(config.args ?? process.argv.slice(2)),
    };
    return parseArgs(withArgs);
  } catch (error) {
    process.stderr.write(`Error: ${describeError(error).errorMessage}\n`);
    return process.exit(1);
  }
}

/**
 * pnpm 10 передаёт разделитель `--` в скрипт буквально (`pnpm seed -- --players 5`), а npm
 * его убирает. Ведущий `--` отбрасывается, чтобы обе формы вызова работали одинаково.
 */
export function withoutLeadingSeparator(args: readonly string[]): string[] {
  return args[0] === '--' ? args.slice(1) : [...args];
}

/** Целое число из аргумента командной строки. */
export function parseIntegerOption(
  name: string,
  value: string | undefined,
  fallback: number,
  min = 1,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!/^\d+$/.test(value) || Number(value) < min || !Number.isSafeInteger(Number(value))) {
    throw new Error(`--${name} must be an integer >= ${min}`);
  }
  return Number(value);
}

/** Значение из фиксированного набора. */
export function parseChoiceOption<T extends string>(
  name: string,
  value: string | undefined,
  choices: readonly T[],
  fallback: T,
): T {
  if (value === undefined) {
    return fallback;
  }
  if (!(choices as readonly string[]).includes(value)) {
    throw new Error(`--${name} must be one of: ${choices.join(', ')}`);
  }
  return value as T;
}

/** JSON из аргумента командной строки (произвольный payload для проверки валидации и DLQ). */
export function parseJsonOption(name: string, value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`--${name} must be valid JSON`);
  }
}
