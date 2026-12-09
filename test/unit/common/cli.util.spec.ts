import {
  parseCliArgs,
  parseIntegerOption,
  parseJsonOption,
} from '../../../src/common/utils/cli.util';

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
