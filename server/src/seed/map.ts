import { fileURLToPath } from 'node:url';
import { loadDotEnv, parseEnv } from '../config/env.js';
import { createLogger } from '../core/log.js';
import { connectMongo, disconnectMongo } from '../db/mongo.js';
import '../models/index.js';
import { rebuildMapLayers } from './run.js';

/**
 * npm run seed:map: rebuilds only the map layers (server/data/osm cache, no
 * download) and replaces them in one transaction. Nothing else in the database changes. A running
 * server keeps the old layers in memory until it restarts.
 */
const log = createLogger();
try {
  loadDotEnv();
  const env = parseEnv(process.env);
  await connectMongo(env.MONGODB_URI, log);
  const r = await rebuildMapLayers({ log, dataDir: fileURLToPath(new URL('../../data', import.meta.url)) });
  log.info('seed:map done: map layers rebuilt; restart the server to serve them', r);
  await disconnectMongo();
} catch (err) {
  log.error('seed:map failed; the map layers are unchanged', { err });
  process.exitCode = 1;
  await disconnectMongo().catch(() => undefined);
}
