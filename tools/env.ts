// Loads `.env.local` (git-ignored) from the repository root into process.env, so every tool and the test
// run use the same database settings on a developer machine. Variables already set in the environment win
// (CI sets them explicitly and has no .env.local). It holds a developer's settings, so a production process never gets them.
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDevelopmentEnv, isProductionEnv } from '../src/platform/config/index.ts';

export const ENV_FILE = fileURLToPath(new URL('../.env.local', import.meta.url));

export class EnvFileRefused extends Error {}

/**
 * NODE_ENV comes from the real environment only (M12-29): with `production` there the file is not read, any other word than
 * `development` or `test` is refused, and the file cannot say "development" for a command that was started without it.
 */
export function loadLocalEnv(path: string = ENV_FILE): boolean {
  if (process.env.NODE_ENV && !isProductionEnv() && !isDevelopmentEnv())
    throw new EnvFileRefused('NODE_ENV must be production, development or test');
  if (isProductionEnv() || !existsSync(path)) return false;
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
    if (key === 'NODE_ENV') {
      if (value === 'production')
        throw new EnvFileRefused('NODE_ENV is production in .env.local: that file is for development only');
      continue;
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

/** Where the development secret store keeps its files (git-ignored under `.local/`). */
export const DEV_SECRETS_DIR_DEFAULT = '.local/dev-secrets';

/**
 * Makes sure `.env.local` has what WhatsApp (Gallabox) needs locally (M4 review H4), adding only what is missing:
 * CRM_WEBHOOK_PARK_KEY (random; it turns the webhook receiver on and keys the hashes of parked events) and
 * CRM_DEV_SECRETS_DIR (the development secret store that holds a connection's key pair). CRM_PUBLIC_BASE_URL cannot be
 * made up here: it must be a public https address Gallabox can reach (a tunnel to the local API), so only a commented
 * line is written; until it is set, connecting WhatsApp answers 503 and the API and the worker warn at start.
 */
export function ensureDevWhatsAppSettings(path: string = ENV_FILE): string[] {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  // a real setting only: a commented-out line does not count (M4 review L8)
  const has = (name: string) => new RegExp(`^\\s*${name}=`, 'm').test(text);
  // the placeholder is written once: a real or a commented line both mean it is there
  const mentioned = (name: string) => new RegExp(`^\\s*#?\\s*${name}=`, 'm').test(text);
  const wanted: [string, () => string][] = [
    ['CRM_WEBHOOK_PARK_KEY', () => randomBytes(36).toString('base64url')],
    ['CRM_DEV_SECRETS_DIR', () => DEV_SECRETS_DIR_DEFAULT],
  ];
  const missing = wanted.filter(([name]) => !has(name));
  const lines = missing.map(([name, make]) => `${name}=${make()}`);
  const addBase = !mentioned('CRM_PUBLIC_BASE_URL');
  if (addBase) lines.push('# CRM_PUBLIC_BASE_URL=https://your-tunnel.example.com');
  if (lines.length === 0) return [];
  const lead = text.length > 0 && !text.endsWith('\n') ? '\n' : '';
  const block = `${lead}# WhatsApp (setup:dev): the webhook receiver key and the dev secret store; set CRM_PUBLIC_BASE_URL to a public\n# https tunnel to the API (see docs/build/CLOUD.md, "WhatsApp locally") to connect a Gallabox number\n${lines.join('\n')}\n`;
  appendFileSync(path, block, { mode: 0o600 });
  chmodSync(path, 0o600);
  return missing.map(([name]) => name);
}
