// Loads `.env.local` (git-ignored) from the repository root into process.env, so every tool and the test
// run use the same database settings on a developer machine. Variables already set in the environment win
// (CI sets them explicitly and has no .env.local).
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ENV_FILE = fileURLToPath(new URL('../.env.local', import.meta.url));

export function loadLocalEnv(path: string = ENV_FILE): boolean {
  if (!existsSync(path)) return false;
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return true;
}

/** The dev-only sign-in settings that `setup:dev` adds to `.env.local` (and `.env.docker.example` only describes). */
export const DEV_MAIL_FILE_DEFAULT = '.local/dev-mail.txt';

/**
 * Makes sure `.env.local` has the keys of the platform's own e-mail-code sign-in and the dev mail file, adding only
 * what is missing (never changes a value that is there; the seed and the API must use the same keys, so they are made
 * once and stay). The keys are random, created on this machine, and `.env.local` is git-ignored. Returns what it added.
 */
export function ensureDevSignInSettings(path: string = ENV_FILE): string[] {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const has = (name: string) => new RegExp(`^\\s*${name}=`, 'm').test(text);
  const wanted: [string, () => string][] = [
    ['CRM_IDENTITY_HMAC_KEY', () => randomBytes(32).toString('base64')],
    ['CRM_IDENTITY_ENCRYPTION_KEY', () => randomBytes(32).toString('base64')],
    ['CRM_DEV_MAIL_FILE', () => DEV_MAIL_FILE_DEFAULT],
  ];
  const missing = wanted.filter(([name]) => !has(name));
  if (existsSync(path)) chmodSync(path, 0o600); // it holds keys: owner only, even when copied from the example
  if (missing.length === 0) return [];
  const lead = text.length > 0 && !text.endsWith('\n') ? '\n' : '';
  const block = `${lead}# Dev sign-in (setup:dev): random local keys; the sign-in code is written to the file below, never e-mailed\n${missing
    .map(([name, make]) => `${name}=${make()}`)
    .join('\n')}\n`;
  appendFileSync(path, block, { mode: 0o600 });
  chmodSync(path, 0o600); // a file created by the append above
  return missing.map(([name]) => name);
}
