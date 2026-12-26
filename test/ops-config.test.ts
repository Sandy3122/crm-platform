// M12-29-F2: an operator command never runs against localhost or crm_dev by accident. Every command in tools/ops reads its
// configuration through `loadOpsConfig` (tools/ops/ops-config.ts): in production it refuses a missing or blank CRM_DB_HOST,
// CRM_DB_NAME or CRM_DB_PASSWORD (naming it, never a value) and says which database and host it works on, never the password.
// Development and tests are unchanged. Synthetic values only.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadOpsConfig } from '../tools/ops/ops-config.ts';

const SECRET = randomUUID();
const PRODUCTION = {
  NODE_ENV: 'production',
  CRM_DB_HOST: 'db.example.invalid',
  CRM_DB_PORT: '5433',
  CRM_DB_NAME: 'crm_ops_check',
  CRM_DB_PASSWORD: SECRET,
};
const refusal = (env: NodeJS.ProcessEnv): string => {
  try {
    loadOpsConfig(env, () => undefined);
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};

describe('loadOpsConfig', () => {
  it('production: refuses each missing or blank database setting, naming it and no value; otherwise says where it works', () => {
    for (const name of ['CRM_DB_HOST', 'CRM_DB_NAME', 'CRM_DB_PASSWORD'] as const)
      for (const value of [undefined, '', ' ']) {
        const text = refusal({ ...PRODUCTION, [name]: value });
        expect(text, `${name}=${JSON.stringify(value)}`).toMatch(
          new RegExp(`^${name} must be set in production: `),
        );
        for (const v of [SECRET, 'db.example.invalid', 'crm_ops_check']) expect(text).not.toContain(v);
      }
    const said: string[] = [];
    const config = loadOpsConfig(PRODUCTION, (line) => said.push(line));
    expect(config.db).toMatchObject({ host: 'db.example.invalid', port: 5433, database: 'crm_ops_check' });
    expect(said).toEqual(['ops: database crm_ops_check on db.example.invalid:5433']);
  });

  it('development and tests: the defaults as before, and nothing said', () => {
    for (const NODE_ENV of ['development', 'test']) {
      const said: string[] = [];
      expect(loadOpsConfig({ NODE_ENV }, (line) => said.push(line)).db).toMatchObject({
        host: 'localhost',
        database: 'crm_dev',
      });
      expect(said).toEqual([]);
    }
  });

  it('a real command stops at once in production without CRM_DB_HOST, and shows no value', () => {
    const run = spawnSync(process.execPath, ['tools/ops/decision-due.ts'], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'production',
        CRM_DB_NAME: 'crm',
        CRM_DB_PASSWORD: SECRET,
      },
    });
    const output = `${run.stdout}${run.stderr}`;
    expect(run.status).not.toBe(0);
    expect(output).toContain('CRM_DB_HOST must be set in production');
    expect(output).not.toContain(SECRET);
  });

  it('every command in tools/ops reads the configuration through it, never loadConfig itself', () => {
    const dir = new URL('../tools/ops/', import.meta.url);
    const files = readdirSync(dir).filter((f) => /\.(ts|mjs)$/.test(f) && f !== 'ops-config.ts');
    expect(files.length).toBeGreaterThan(15);
    const wrong: string[] = [];
    let users = 0;
    for (const f of files) {
      const text = readFileSync(new URL(f, dir), 'utf8');
      if (/\bloadConfig\b/.test(text)) wrong.push(`${f}: loadConfig`);
      const usesDb = /new Database\(|config\.db\b/.test(text);
      if (usesDb && !/\bloadOpsConfig\(/.test(text)) wrong.push(`${f}: a database without loadOpsConfig`);
      if (/\bloadOpsConfig\(/.test(text)) users++;
    }
    expect(wrong).toEqual([]);
    expect(users).toBeGreaterThanOrEqual(16);
  });
});
