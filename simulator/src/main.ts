import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startSimulator } from './index.js';

/** Standalone entry: `npm run start -w @greenfleet/simulator` (Compose service `simulator`). */

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const need = (k: string): string => {
  const v = process.env[k]?.trim();
  if (!v) {
    console.error(JSON.stringify({ level: 'error', msg: 'missing environment variable', key: k }));
    process.exit(1);
  }
  return v;
};

const line = (level: string) => (msg: string, fields?: Record<string, unknown>) =>
  process.stdout.write(JSON.stringify({ t: new Date().toISOString(), level, msg, service: 'simulator', ...fields }) + '\n');
const log = { info: line('info'), warn: line('warn'), error: line('error') };

const sim = await startSimulator({
  mqttUrl: `mqtt://${process.env.MQTT_HOST ?? '127.0.0.1'}:${process.env.MQTT_PORT ?? '1883'}`,
  mqttUser: need('MQTT_SIM_USER'),
  mqttPass: need('MQTT_SIM_PASS'),
  serverUrl: process.env.SIM_SERVER_URL ?? `http://127.0.0.1:${process.env.PORT ?? '4000'}`,
  deviceToken: need('SIM_DEVICE_TOKEN'),
  mongoUri: need('MONGODB_URI'),
  log,
});

const shutdown = () => {
  void sim.stop().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
