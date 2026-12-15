import { describe, expect, it } from 'vitest';
import { backtestText, score, type Alert, type LabelRun } from './backtest.js';

/** The info-box sentence follows the design's three examples (Settings 20, 21) from computed numbers. */
describe('backtest text (EXT-SET-02, design 20 / 21)', () => {
  it('reproduces the design sentences from the design numbers', () => {
    expect(backtestText({ alerts: 11, falseAlarms: 6, realEvents: 3, missed: 0, late: 0, minMarginC: 7.1 }, 50)).toBe('11 alerts, 6 of them false alarms. Drivers would learn to ignore it.');
    expect(backtestText({ alerts: 4, falseAlarms: 1, realEvents: 3, missed: 0, late: 0, minMarginC: 5.4 }, 50)).toBe('4 alerts, 1 false alarm. Every real heat event caught at least 5°C before 50°C.');
    expect(backtestText({ alerts: 2, falseAlarms: 0, realEvents: 2, missed: 0, late: 1, minMarginC: 1.2 }, 50)).toBe('2 alerts, no false alarms, but one heat event caught only 1.2°C before 50°C.');
  });

  it('says what it found when it differs from the design', () => {
    expect(backtestText({ alerts: 0, falseAlarms: 0, realEvents: 0, missed: 0, late: 0, minMarginC: null }, 50)).toBe('No alerts and no real heat events.');
    expect(backtestText({ alerts: 0, falseAlarms: 0, realEvents: 2, missed: 2, late: 0, minMarginC: null }, 50)).toBe('No alerts, but two real heat events missed.');
    expect(backtestText({ alerts: 3, falseAlarms: 0, realEvents: 3, missed: 1, late: 0, minMarginC: 6 }, 50)).toBe('3 alerts, no false alarms, but one real heat event missed.');
    expect(backtestText({ alerts: 1, falseAlarms: 0, realEvents: 0, missed: 0, late: 0, minMarginC: null }, 50)).toBe('1 alert, no false alarms. No real heat events in this period.');
    // A false-alarm share of exactly half is not "most": the margin sentence follows.
    expect(backtestText({ alerts: 4, falseAlarms: 2, realEvents: 2, missed: 0, late: 0, minMarginC: 8.9 }, 48)).toBe('4 alerts, 2 of them false alarms. Every real heat event caught at least 8°C before 48°C.');
  });
});

/** Ground truth from labels: correct = overlaps a labelled episode on that van. */
describe('backtest scoring against labelled episodes', () => {
  const M = 60_000;
  const alert = (v: string, at: number, lastAt = at, tp = 38): Alert => ({ v, at: at * M, lastAt: lastAt * M, tp, targetC: 50, trigger: 'z' });
  const label = (v: string, from: number, to: number, hot: [number, number] | null = null, scored = true): LabelRun => ({
    v, from: from * M, to: to * M, scored, hotFirst: hot ? hot[0] * M : null, hotLast: hot ? hot[1] * M : null,
  });

  it('an alert overlapping a label is correct; one overlapping none is false, even near a label on another van', () => {
    const labels = [label('EV-01', 100, 160), label('EV-02', 300, 340)];
    const s = score(3, [alert('EV-01', 120, 150), alert('EV-01', 200), alert('EV-03', 310)], labels);
    expect(s.falseAlarms.map((a) => [a.v, a.at / M])).toEqual([['EV-01', 200], ['EV-03', 310]]);
  });

  it('an alert episode that runs into a label counts as correct (overlap, not only its first minute)', () => {
    const s = score(3, [alert('EV-01', 80, 101)], [label('EV-01', 100, 160)]);
    expect(s.falseAlarms).toEqual([]);
  });

  it('real events (pack ≥ 46 °C) and early warnings (below) are reported apart', () => {
    const labels = [label('EV-01', 100, 160, [130, 140]), label('EV-02', 100, 160), label('EV-03', 100, 160), label('EV-04', 100, 160, [120, 125])];
    const s = score(3, [alert('EV-01', 110, 150, 41.2), alert('EV-02', 120)], labels);
    expect(s).toMatchObject({ realEvents: 2, caught: 1, missed: 1, minMarginC: 8.8, late: 0, earlyWarnings: 2, warned: 1 });
  });

  it('caught needs the alert to open before the pack\'s last minute at ≥ 46 °C; margin < 3 °C is late', () => {
    const labels = [label('EV-01', 100, 200, [130, 140])];
    expect(score(3, [alert('EV-01', 141, 160)], labels)).toMatchObject({ caught: 0, missed: 1 });
    expect(score(3, [alert('EV-01', 135, 160, 48.4)], labels)).toMatchObject({ caught: 1, late: 1, minMarginC: 1.6 });
  });

  it('labels outside the scored window are not counted as events, but still make an overlapping alert correct', () => {
    const s = score(3, [alert('EV-01', 110)], [label('EV-01', 100, 160, [120, 130], false)]);
    expect(s).toMatchObject({ realEvents: 0, earlyWarnings: 0 });
    expect(s.falseAlarms).toEqual([]);
  });
});
