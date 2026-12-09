/** Ошибка, брошенная синхронным вызовом; если вызов не бросил ошибку, тест падает. */
export function thrownBy(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the call to throw');
}
