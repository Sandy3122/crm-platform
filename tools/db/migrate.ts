// Runs graphile-migrate with `.env.local` loaded:  node tools/db/migrate.ts migrate | watch --once | commit ...
import { spawnSync } from 'node:child_process';
import { loadLocalEnv } from '../env.ts';

loadLocalEnv();
const r = spawnSync('npx', ['graphile-migrate', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
  shell: process.platform === 'win32',
});
process.exitCode = r.status ?? 1;
