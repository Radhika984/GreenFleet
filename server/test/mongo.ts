import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import '../src/models/index.js';

/** One in-memory MongoDB (8.0.38, see package.json config) per test file. */
export async function startTestDb(): Promise<{ stop: () => Promise<void>; uri: string }> {
  const server = await MongoMemoryServer.create();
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
