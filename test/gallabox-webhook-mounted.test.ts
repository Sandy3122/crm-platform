// M4: the Gallabox webhook receiver is served by the real composition when a park key is configured (it was only
// mounted with a Meta app secret, which no entry point passes, so a provider could never reach the platform).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { systemClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { Database } from '../src/platform/db/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { createTestDb, type TestDb } from './support/db.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => t?.dispose());

const post = async (port: number, path: string) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    body: '{}',
    headers: { 'content-type': 'application/json' },
  });

describe('the Gallabox webhook route in the real composition', () => {
  it('is served when CRM_WEBHOOK_PARK_KEY is set: a wrong token answers 401, not 404', async () => {
    const config = loadConfig({ ...process.env, CRM_WEBHOOK_PARK_KEY: 'p'.repeat(40), CRM_HTTP_PORT: '0' });
    const db = new Database(t.config);
    const log = createLogger({}).with({ tenantId: 'platform', correlationId: 'test' });
    const { server } = composeApi({ db, config, log, clock: systemClock });
    const port = await server.listen();
    try {
      const res = await post(port, `/webhooks/gallabox/${'x'.repeat(43)}`);
      expect(res.status).toBe(401);
    } finally {
      await server.shutdown();
    }
  });

  it('is not served without the key', async () => {
    const env = { ...process.env, CRM_HTTP_PORT: '0' } as NodeJS.ProcessEnv;
    delete env.CRM_WEBHOOK_PARK_KEY;
    const config = loadConfig(env);
    const db = new Database(t.config);
    const log = createLogger({}).with({ tenantId: 'platform', correlationId: 'test' });
    const { server } = composeApi({ db, config, log, clock: systemClock });
    const port = await server.listen();
    try {
      expect((await post(port, `/webhooks/gallabox/${'x'.repeat(43)}`)).status).toBe(404);
    } finally {
      await server.shutdown();
    }
  });

  it('a park key shorter than 32 characters is refused at start', () => {
    expect(() => loadConfig({ ...process.env, CRM_WEBHOOK_PARK_KEY: 'short' })).toThrow(/32 characters/);
  });
});
