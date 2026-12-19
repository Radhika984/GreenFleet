// Used by `npm run dev:all`: starts the Compose MongoDB and waits until its healthcheck
// passes (replica set ready). Explains the usual failure, Docker Desktop not running.
import { spawnSync } from 'node:child_process';

const run = (args, opts = {}) => spawnSync('docker', args, { encoding: 'utf8', ...opts });

if (run(['info', '--format', '{{.ServerVersion}}']).status !== 0) {
  console.error('\n[db] Docker is not running. Start Docker Desktop, wait until it says "Engine running", then run npm run dev:all again.\n');
  process.exit(1);
}

console.log('[db] starting MongoDB (docker compose up -d --wait mongo) …');
const up = run(['compose', 'up', '-d', '--wait', 'mongo'], { stdio: 'inherit' });
if (up.status !== 0) {
  console.error('\n[db] MongoDB did not become healthy. See the output above, or run: docker compose logs mongo\n');
  process.exit(up.status ?? 1);
}
console.log('[db] MongoDB is healthy');
