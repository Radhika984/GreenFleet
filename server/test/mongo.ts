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
/**
 * Every instance this file started (also one still starting when a hook timed out), so the per-file
 * safety net (test/setup-mongo.ts) can stop it with cleanup even when a test fails or times out.
 */
const started = new Set<Promise<MongoMemoryReplSet>>();

/** Stops an instance and deletes its data folder (91 folders, 21.8 GB, had been left). */
export async function stopWithCleanup(server: MongoMemoryReplSet): Promise<void> {
  await server.stop({ doCleanup: true, force: true });
}

/** Stops whatever this file started and did not stop (test/setup-mongo.ts, afterAll). */
export async function stopAllTestDbs(): Promise<number> {
  const pending = [...started];
  started.clear();
  await mongoose.disconnect().catch(() => undefined);
  const servers = (await Promise.allSettled(pending)).flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  await Promise.allSettled(servers.map(stopWithCleanup));
  return servers.length;
}

export async function startTestDb(): Promise<{ stop: () => Promise<void>; uri: string; startMs: number; dbPath: string | null }> {
  const t0 = performance.now();
  const creating = MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' },
    // A full suite starts several instances next to real-time simulator runs: 10 s (the default) was too short under load.
    instanceOpts: [{ launchTimeout: 60_000 }],
  });
  started.add(creating);
  const server = await creating;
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
    dbPath: server.servers[0]?.instanceInfo?.dbPath ?? null,
    stop: async () => {
      started.delete(creating);
      try {
        await mongoose.disconnect();
      } finally {
        await stopWithCleanup(server);
      }
    },
  };
}

export async function clearDb(): Promise<void> {
  const db = mongoose.connection.db;
  if (!db) return;
  for (const c of await db.collections()) await c.deleteMany({});
}
