// Used by `npm run dev:all`: waits until /api/health reports the pipeline (the runtime,
// including the MQTT broker, starts after the HTTP port opens), then the simulator starts. Gives up after 3 minutes.
import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = `http://127.0.0.1:${process.env.PORT ?? '4000'}/api/health`;
const deadline = Date.now() + 180_000;

console.log(`waiting for the server at ${url} …`);
for (;;) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    if (res.ok && (await res.json()).pipeline) break;
  } catch {
    // not up yet
  }
  if (Date.now() > deadline) {
    console.error('the server did not answer within 3 minutes; see the [server] lines above');
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 1000));
}
console.log('server is up, starting the simulator');
