import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import '../src/models/index.js';

/**
 * One in-memory MongoDB (8.0.38, see package.json config) per test file, run as a single-node
 * replica set so transactions work exactly as on Docker (rs0) and Atlas.
 */
export async function startTestDb(): Promise<{ stop: () => Promise<void>; uri: string }> {
  const server = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  const uri = server.getUri('greenfleet_test');
  await mongoose.connect(uri);
  return {
    uri,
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
