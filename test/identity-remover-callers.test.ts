// M12-09 (isolation audit): the role that can remove a sign-in is out of reach of the API and the workers. A process gets its
// pool only when it asks for it, and only the operator's offboarding tool does.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { identityRemoverRole, loadConfig } from '../src/platform/config/index.ts';
import { Database } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createTestDb, type TestDb } from './support/db.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.dispose();
});

/** The .ts files under src and tools whose text matches. */
const filesWith = (pattern: RegExp): string[] =>
  ['src', 'tools']
    .flatMap((dir) =>
      readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.ts'))
        .map((f) => join(dir, f)),
    )
    .filter((f) => pattern.test(readFileSync(f, 'utf8')))
    .sort();

describe('who can reach crm_identity_remover', () => {
  it('one file uses the helper, one tool asks for the pool; main.ts and worker.ts do neither', () => {
    expect(filesWith(/\bwithIdentityRemover\b/)).toEqual([
      'src/platform/db/index.ts',
      'src/platform/tenancy/unused-identities.ts',
    ]);
    expect(filesWith(/\bidentityRemover(Role)?\b/)).toEqual([
      'src/platform/config/index.ts',
      'src/platform/db/index.ts',
      'tools/ops/offboard-tenant.ts',
    ]);
    // nothing in src (the API and the workers) imports the removal: only the tool does
    expect(filesWith(/(from |import\()'[^']*unused-identities\.ts'/)).toEqual([
      'tools/ops/offboard-tenant.ts',
    ]);
  });

  it('a process that did not ask for the pool cannot open the transaction', async () => {
    const db = new Database(t.config);
    try {
      await expect(db.withIdentityRemover(uuidv7(), async () => 1)).rejects.toMatchObject({
        code: 'identity_remover_unavailable',
      });
    } finally {
      await db.close();
    }
  });

  it('production needs a password of its own, and the usual configuration never holds it', () => {
    const own = 'remover-only-not-real';
    const prod = { NODE_ENV: 'production', CRM_DB_PASSWORD: 'shared-not-real' };
    expect(identityRemoverRole(prod)).toBeUndefined();
    expect(
      identityRemoverRole({ ...prod, CRM_DB_IDENTITY_REMOVER_PASSWORD: prod.CRM_DB_PASSWORD }),
    ).toBeUndefined();
    expect(identityRemoverRole({ ...prod, CRM_DB_IDENTITY_REMOVER_PASSWORD: own })?.password).toBe(own);
    const usual = loadConfig({ NODE_ENV: 'test', CRM_DB_IDENTITY_REMOVER_PASSWORD: own });
    expect(JSON.stringify(usual)).not.toContain(own);
  });
});
