import mongoose from 'mongoose';
import type { Logger } from '../core/log.js';

mongoose.set('strictQuery', true);
// Never auto-build indexes on connect in production; syncIndexes() runs after migrations.
mongoose.set('autoIndex', false);

export async function connectMongo(uri: string, log: Logger): Promise<typeof mongoose> {
  mongoose.connection.on('disconnected', () => log.warn('db disconnected'));
  mongoose.connection.on('reconnected', () => log.info('db reconnected'));
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000, maxPoolSize: 10 });
  log.info('db connected', { db: mongoose.connection.name });
  return mongoose;
}

export function isDbConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}

/** Builds the indexes declared on every registered model (and drops stale ones). */
export async function syncAllIndexes(log: Logger): Promise<void> {
  for (const name of mongoose.modelNames()) {
    await mongoose.model(name).syncIndexes();
  }
  log.info('indexes synced', { models: mongoose.modelNames().length });
}

export const BYTES_PER_MB = 1024 * 1024;

/**
 * Database usage in MB = dataSize + indexSize (uncompressed logical size), the measure
 * the storage guard compares with the Atlas M0 limit. To be re-checked against Atlas's
 * own accounting in Phase 12 (G3).
 */
export async function getUsageMb(): Promise<number> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('db not connected');
  const stats = await db.stats();
  return (Number(stats.dataSize) + Number(stats.indexSize)) / BYTES_PER_MB;
}
