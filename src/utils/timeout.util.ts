export type WithinResult<T> =
  | { settled: true; value: T }
  | { settled: false; late: Promise<T> };

/**
 * Waits for `work` at most `ms`. On time: its value (a rejection is re-thrown as usual). Too slow: `{ settled: false }`
 * and the still-running promise as `late`, which the caller must handle (it is not cancelled: JS cannot cancel it).
 * Needed where a dependency can hang rather than fail, such as Bull's `queue.add` while Redis is down.
 */
export async function settleWithin<T>(
  work: Promise<T>,
  ms: number,
): Promise<WithinResult<T>> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    const winner = await Promise.race([
      work.then((value) => ({ value })),
      timedOut,
    ]);
    return winner === 'timeout'
      ? { settled: false, late: work }
      : { settled: true, value: winner.value };
  } finally {
    clearTimeout(timer);
  }
}
