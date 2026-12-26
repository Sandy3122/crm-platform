// M16-13a part 2, point 2 of the outline: which process may reach Meta. Development, tests and CI never do; production does, through
// Meta's one host and one version, with no test seam. No database; the fake of Meta stands behind a router (support/ad-meta-product.ts)
// and a request to any other host is a failure.
//   * the adapter's sender and the token check refuse to run without test seams when NODE_ENV is development, test or not set:
//     no request is made, not even to the fake
//   * in production the same sender goes to `https://graph.facebook.com/v27.0/<dataset>/events` and nowhere else, the token in the body
//   * test seams are refused in production (the real host is production's; the fake is not)
//   * the API composed for development or test makes no token check: a Connect there makes no request (and still works)
//   * the API composed as production does reaches Meta for the check (ad-meta-connect.test.ts proves what it does with the answer)
// Not covered: worker.ts's own choice of senders (it is one expression of `config.production`, proved by what the sender does in the
// end-to-end file under the product's wiring); real network.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AdResultsError,
  checkMetaToken,
  createMetaSender,
  META_API_VERSION,
  META_GRAPH_HOST,
} from '../src/platform/adresults/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { newSecretRef } from '../src/platform/secrets/index.ts';
import { productionMeta } from './support/ad-meta-product.ts';
import { datasetId, letters, PATHS, setMode, startRig } from './support/ad-result-routes-rig.ts';
import { DATASETS, FAKE_BASE, type MetaFake, TOKEN } from './support/meta-events-fake.ts';

const clock = new TestClock('2036-07-01T09:00:00Z');
const meta = productionMeta(clock);
let fake: MetaFake;
beforeEach(() => {
  fake = meta.begin();
});
afterEach(() => {
  fake.assertClean();
  meta.end();
});

const ref = newSecretRef('meta_events_token');
const options = () => ({
  clock,
  leadEventSource: 'CRM',
  account: async () => ({ datasetId: DATASETS.results, purpose: 'results' as const, secretRef: ref }),
  secrets: { reveal: async () => TOKEN },
});
const message = () =>
  ({
    eventId: `ev_wiring_${randomUUID().slice(0, 8)}`,
    target: 'QualifiedLead',
    eventTime: new Date(clock.now().getTime() - 3_600_000),
    metaLeadId: '123456789012345678',
  }) as never;
const sendOf = (sender: ReturnType<typeof createMetaSender>) =>
  sender.send(message(), {
    mode: 'live',
    signal: new AbortController().signal,
    connection: { id: randomUUID(), secretRef: ref },
  });

/** NODE_ENV as given, for one call */
async function under<T>(env: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  const was = process.env.NODE_ENV;
  if (env === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = env;
  try {
    return await fn();
  } finally {
    if (was === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = was;
  }
}

describe('outside production the adapter cannot reach Meta', () => {
  it.each(['development', 'test', undefined])(
    'NODE_ENV %s: no sender without test seams, no token check, no request at all',
    async (env) => {
      await under(env, async () => {
        expect(() => createMetaSender(options())).toThrow(AdResultsError);
        await expect(
          checkMetaToken({ datasetId: DATASETS.results, token: TOKEN, clock }),
        ).rejects.toBeInstanceOf(AdResultsError);
      });
      expect(fake.calls, 'not even the fake was asked').toHaveLength(0);
    },
  );

  it('the refusal is by the environment alone: no value in the options can switch it off', async () => {
    await under('test', async () => {
      for (const extra of [{ baseUrl: META_GRAPH_HOST }, { production: true }, { host: META_GRAPH_HOST }])
        expect(() => createMetaSender({ ...options(), ...extra } as never), JSON.stringify(extra)).toThrow(
          AdResultsError,
        );
    });
    expect(fake.calls).toHaveLength(0);
  });

  it('with test seams (the fake) it works in development and test, and is refused in production', async () => {
    const seams = { fetch: fake.fetch, baseUrl: FAKE_BASE };
    for (const env of ['development', 'test']) {
      const answer = await under(env, () => sendOf(createMetaSender({ ...options(), testSeams: seams })));
      expect(answer).toEqual({ kind: 'accepted' });
    }
    await under('production', async () => {
      let thrown: unknown;
      try {
        await sendOf(createMetaSender({ ...options(), testSeams: seams }));
      } catch (e) {
        thrown = e;
      }
      expect(thrown, 'a seam in production is refused, at construction or at the first send').toBeInstanceOf(
        AdResultsError,
      );
    });
    expect(fake.requests(), 'only the two development and test sends').toBe(2);
  });
});

describe('in production the adapter reaches Meta’s one host and one version', () => {
  it('the same sender, with no seam, asks `graph.facebook.com/v27.0/<dataset>/events` with the token in the body, and the check asks the dataset', async () => {
    const answer = await under('production', async () => {
      const sender = createMetaSender(options());
      const sent = await sendOf(sender);
      const checked = await checkMetaToken({ datasetId: DATASETS.results, token: TOKEN, clock });
      return { sent, checked };
    });
    expect(answer).toEqual({ sent: { kind: 'accepted' }, checked: 'connected' });
    expect(META_API_VERSION).toBe('v27.0');
    const [event, check] = fake.calls;
    expect(event?.method).toBe('POST');
    expect(event?.url).toBe(`${FAKE_BASE}/${META_API_VERSION}/${DATASETS.results}/events`);
    expect(new URLSearchParams(event?.body ?? '').get('access_token')).toBe(TOKEN);
    expect(event?.url).not.toContain(TOKEN);
    expect(check?.method).toBe('GET');
    expect(check?.url.split('?')[0]).toBe(`${FAKE_BASE}/${META_API_VERSION}/${DATASETS.results}`);
    expect(check?.url, 'the token is never in an address').not.toContain(TOKEN);
    expect(check?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(fake.calls).toHaveLength(2);
  });
});

describe('the API composed outside production makes no token check', () => {
  it('a Connect in development or test makes no request to Meta (not even to the fake) and saves the token as before', async () => {
    const r = await startRig();
    try {
      const s = await r.side('No check outside production');
      await setMode(r, s, 'test');
      const tok = `tok${letters(30)}`;
      const x = await r.call(s.admin, 'PUT', `${PATHS.connections}/meta/test`, {
        body: { account_id: datasetId(), token: tok },
      });
      expect(x.status, x.text).toBe(200);
      expect(x.json).toMatchObject({ status: 'active', health: 'ok', health_code: null });
      expect(x.json.warnings).not.toContain('token_not_checked');
      expect(fake.calls, 'no request reached Meta').toHaveLength(0);
    } finally {
      await r.stop();
    }
  }, 180_000);
});
