/** Injectable clock: real in production, fixed or stepped in tests. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export function fixedClock(at: Date | string): Clock & { set(at: Date | string): void } {
  let current = new Date(at);
  return {
    now: () => new Date(current),
    set: (next) => {
      current = new Date(next);
    },
  };
}

/**
 * A fake clock that starts at a fixed instant and then runs with real time (tests on the real
 * simulator, which ticks in real time): the time of day is fixed, so every branch that depends on
 * it is the same on every run. jumpTo() moves it to a later instant, as when a planned slot comes.
 */
export function runningClock(startAt: Date | string, realNow: () => number = Date.now): Clock & { jumpTo(at: Date | string | number): void } {
  let base = new Date(startAt).getTime();
  let realBase = realNow();
  return {
    now: () => new Date(base + (realNow() - realBase)),
    jumpTo: (at) => {
      const next = new Date(at).getTime();
      const current = base + (realNow() - realBase);
      if (next < current) throw new Error('runningClock only moves forward');
      base = next;
      realBase = realNow();
    },
  };
}
