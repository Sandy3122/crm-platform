// Runs graphile-migrate with `.env.local` loaded:  node tools/db/migrate.ts migrate | watch --once | commit ...
import { spawnSync } from 'node:child_process';
import { EnvFileRefused, loadLocalEnv } from '../env.ts';

try {
  loadLocalEnv();
} catch (e) {
  if (!(e instanceof EnvFileRefused)) throw e;
  console.error(`migrate: refused, nothing was changed: ${e.message}`);
  process.exit(1);
}
const r = spawnSync('npx', ['graphile-migrate', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
  shell: process.platform === 'win32',
});
process.exitCode = r.status ?? 1;
