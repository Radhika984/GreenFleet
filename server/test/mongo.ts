import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import '../src/models/index.js';

/** Above this an in-memory MongoDB start is reported as a warning: the 60 s launch timeout must not hide real slowness. */
export const MONGO_START_WARN_MS = 20_000;

/** The line printed for every start: how long the replica set took to be ready for queries. */
export function mongoStartLine(ms: number): { level: 'info' | 'warn'; text: string } {
  const s = (ms / 1000).toFixed(1);
  return ms > MONGO_START_WARN_MS
    ? { level: 'warn', text: `[test-db] WARNING: in-memory MongoDB took ${s} s to start (over ${MONGO_START_WARN_MS / 1000} s; the machine is overloaded or slow)` }
    : { level: 'info', text: `[test-db] in-memory MongoDB started in ${s} s` };
}

/**
 * One in-memory MongoDB (8.0.38, see package.json config) per test file, run as a single-node
 * replica set so transactions work exactly as on Docker (rs0) and Atlas.
 */
export async function startTestDb(): Promise<{ stop: () => Promise<void>; uri: string; startMs: number }> {
  const t0 = performance.now();
  const server = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' },
    // A full suite starts several instances next to real-time simulator runs: 10 s (the default) was too short under load.
    instanceOpts: [{ launchTimeout: 60_000 }],
  });
  const uri = server.getUri('greenfleet_test');
  await mongoose.connect(uri);
  // Launch to first connection, logged in every run (vitest labels the line with the test file).
  const startMs = Math.round(performance.now() - t0);
  const line = mongoStartLine(startMs);
  if (line.level === 'warn') console.warn(line.text);
  else console.info(line.text);
  return {
    uri,
    startMs,
    stop: async () => {
      await mongoose.disconnect();
      await server.stop();
    },
  };
}

export async function clearDb(): Promise<void> {
  const db = mongoose.connection.db;
  if (!db) return;
  for (const c of await db.collections()) await c.deleteMany({});
}
