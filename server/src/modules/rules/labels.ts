import type { Logger } from '../../core/log.js';
import { EpisodeLabel, SLIM_RETENTION_DAYS } from '../telemetry/model.js';

/**
 * Live ground truth for the backtest: an injected demo fault is a known
 * abnormal episode, labelled from the injection until the simulator reports the fault cleared.
 * The detector's own detections are never labels (they cannot judge the detector).
 */
export interface DemoLabels {
  open(v: string, at: Date): Promise<void>;
  close(v: string, at: Date): Promise<void>;
}

export function demoLabels(log: Logger): DemoLabels {
  return {
    async open(v, at) {
      try {
        await EpisodeLabel.updateOne(
          { v, from: at },
          { $setOnInsert: { to: null, kind: 'injected', extraC: null, peakC: null, source: 'demo', expireAt: new Date(at.getTime() + SLIM_RETENTION_DAYS * 86_400_000), seeded: false } },
          { upsert: true },
        );
      } catch (err) {
        log.error('demo fault label not saved', { van: v, err });
      }
    },
    async close(v, at) {
      try {
        await EpisodeLabel.updateMany({ v, source: 'demo', to: null }, { $set: { to: at } });
      } catch (err) {
        log.error('demo fault label not closed', { van: v, err });
      }
    },
  };
}
