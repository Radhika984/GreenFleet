import { describe, expect, it } from 'vitest';
import { fixedClock, runningClock } from './clock.js';

describe('test clocks', () => {
  it('fixedClock stands still until set', () => {
    const c = fixedClock('2030-03-13T01:30:00Z');
    expect(c.now().toISOString()).toBe('2030-03-13T01:30:00.000Z');
    c.set('2030-03-13T02:00:00Z');
    expect(c.now().toISOString()).toBe('2030-03-13T02:00:00.000Z');
  });

  it('runningClock starts at a fixed instant, runs with real time and only jumps forward', () => {
    let real = 1_000_000;
    const c = runningClock('2030-03-13T07:00:00+05:30', () => real);
    expect(c.now().toISOString()).toBe('2030-03-13T01:30:00.000Z');
    real += 90_000;
    expect(c.now().toISOString()).toBe('2030-03-13T01:31:30.000Z');
    c.jumpTo('2030-03-13T04:00:00Z');
    expect(c.now().toISOString()).toBe('2030-03-13T04:00:00.000Z');
    real += 1_000;
    expect(c.now().toISOString()).toBe('2030-03-13T04:00:01.000Z');
    expect(() => c.jumpTo('2030-03-13T03:00:00Z')).toThrow('only moves forward');
  });
});
