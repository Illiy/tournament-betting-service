export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
}

/**
 * Повторяет проверку, пока она не пройдёт: обработка сообщений RabbitMQ асинхронна,
 * поэтому E2E-тест ждёт результата, а не фиксированное время.
 */
export async function eventually<T>(
  check: () => T | Promise<T>,
  { timeoutMs = 15_000, intervalMs = 50 }: WaitOptions = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error;
      }
    }
    await sleep(intervalMs);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Точка встречи нескольких транзакций: каждая ждёт, пока до неё дойдут все.
 * Повторная попытка той же транзакции (после deadlock) проходит без ожидания.
 */
export function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const allArrived = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived === parties) {
      release();
    }
    await allArrived;
  };
}
