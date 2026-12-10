import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import {
  parseCliArgs,
  parseIntegerOption,
  parseJsonOption,
  runCli,
  useCliLogLevel,
} from '../../../apps/api/src/common/utils/cli.util';

/** Ошибка, которой заглушка process.exit прерывает выполнение вместо выхода из Jest. */
class ExitCalled extends Error {
  constructor(readonly code: string | number | null | undefined) {
    super(`process.exit(${String(code)})`);
  }
}

describe('parseCliArgs', () => {
  const options = {
    bet: { type: 'string' },
    currency: { type: 'string', default: 'USD' },
  } as const;
  let stderr: jest.SpiedFunction<typeof process.stderr.write>;
  let exit: jest.SpiedFunction<typeof process.exit>;

  beforeEach(() => {
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    exit = jest.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitCalled(code);
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('ignores the leading -- that pnpm passes to the script', () => {
    const { values } = parseCliArgs({ args: ['--', '--bet', 'b-1'], options, strict: true });
    expect(values.bet).toBe('b-1');
  });

  it('reads process.argv without the leading -- when no args are given', () => {
    const original = process.argv;
    process.argv = ['node', 'script.ts', '--', '--bet', 'b-2'];
    try {
      const { values } = parseCliArgs({ options, strict: true });
      expect(values.bet).toBe('b-2');
    } finally {
      process.argv = original;
    }
  });

  it('returns the parsed values with defaults', () => {
    const { values } = parseCliArgs({ args: ['--bet', 'b-1'], options, strict: true });

    expect(values).toEqual({ bet: 'b-1', currency: 'USD' });
    expect(exit).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it.each([
    [['--bet-id', 'b-1'], "Error: Unknown option '--bet-id'"],
    [['--bet'], "Error: Option '--bet <value>' argument missing"],
  ])('reports %j in one line and exits with code 1', (args, message) => {
    expect(() => parseCliArgs({ args, options, strict: true })).toThrow(ExitCalled);

    expect(exit).toHaveBeenCalledWith(1);
    expect(stderr).toHaveBeenCalledTimes(1);
    const output = String(stderr.mock.calls[0]?.[0]);
    expect(output.startsWith(message)).toBe(true);
    // Одна строка без стека вызовов.
    expect(output.trimEnd().split('\n')).toHaveLength(1);
  });
});

describe('useCliLogLevel', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('logs only warnings by default, whatever LOG_LEVEL the service runs with', () => {
    // В контейнере приложения LOG_LEVEL=info: CLI не должен смешивать лог с результатом.
    const env: NodeJS.ProcessEnv = { LOG_LEVEL: 'info' };
    useCliLogLevel(env);
    expect(env.LOG_LEVEL).toBe('warn');
  });

  it('takes the level from CLI_LOG_LEVEL', () => {
    const env: NodeJS.ProcessEnv = { LOG_LEVEL: 'warn', CLI_LOG_LEVEL: 'debug' };
    useCliLogLevel(env);
    expect(env.LOG_LEVEL).toBe('debug');
  });

  it('exits with one line in stderr for an unknown level', () => {
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    jest.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitCalled(code);
    });

    expect(() => useCliLogLevel({ CLI_LOG_LEVEL: 'verbose' })).toThrow(new ExitCalled(1));
    expect(stderr).toHaveBeenCalledWith(
      'Error: CLI_LOG_LEVEL must be one of: trace, debug, info, warn, error, fatal, silent\n',
    );
  });
});

describe('parseIntegerOption', () => {
  it('returns the fallback when the option is absent', () => {
    expect(parseIntegerOption('repeat', undefined, 1)).toBe(1);
  });

  it('parses a whole number', () => {
    expect(parseIntegerOption('players', '100000', 1)).toBe(100_000);
    expect(parseIntegerOption('rollbacks', '0', 0, 0)).toBe(0);
  });

  it.each(['0', '-1', '1.5', '1e3', ' 2', 'abc', '9007199254740993'])('rejects %j', (value) => {
    expect(() => parseIntegerOption('repeat', value, 1)).toThrow(
      '--repeat must be an integer >= 1',
    );
  });
});

describe('parseJsonOption', () => {
  it('parses JSON', () => {
    expect(parseJsonOption('payload', '{"winAmount":-1}')).toEqual({ winAmount: -1 });
  });

  it('rejects invalid JSON with the option name', () => {
    expect(() => parseJsonOption('payload', '{not json')).toThrow('--payload must be valid JSON');
  });
});

describe('runCli', () => {
  const INVALID = 'Config validation error: "RABBITMQ_PREFETCH" must be a number';

  /** Модуль CLI-скрипта, конфигурация которого не проходит проверку (асинхронный forRoot). */
  @Module({
    imports: [
      ConfigModule.forRoot({
        ignoreEnvFile: true,
        validate: () => {
          throw new Error(INVALID);
        },
      }),
    ],
  })
  class InvalidConfigModule {}

  let stdout: jest.SpiedFunction<typeof process.stdout.write>;
  let stderr: jest.SpiedFunction<typeof process.stderr.write>;
  let exit: jest.SpiedFunction<typeof process.exit>;
  let abort: jest.SpiedFunction<typeof process.abort>;

  beforeEach(() => {
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    // Nest по умолчанию сам завершает процесс при ошибке запуска: заглушки не дают
    // ему завершить Jest и превращают такой выход в падение теста.
    exit = jest.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitCalled(code);
    });
    abort = jest.spyOn(process, 'abort').mockImplementation(() => {
      throw new ExitCalled('abort');
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.exitCode = undefined;
  });

  // Ошибка запуска — одна строка «Error: …» в stderr, как остальные ошибки CLI, а не
  // текстовый лог Nest со стеком и завершением процесса.
  it('reports a startup failure as one line and sets exit code 1', async () => {
    const main = jest.fn();

    await runCli(InvalidConfigModule, main);

    expect(main).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls).toEqual([[`Error: ${INVALID}\n`]]);
    expect(process.exitCode).toBe(1);
  });
});
