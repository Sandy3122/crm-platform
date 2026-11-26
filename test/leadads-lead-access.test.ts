// M5-04 (condition (c) of the M5-02 and M5-03 reviews): `checkLeadAccess` of the Graph client reads the first listed
// form's leads, so a STALE first form (listed, but its leads answer "not found") made a real Page "not found" and the
// connect refuse it. A stale first form must be tried past; a real refusal, an unknown Page and a dead token must not
// be swallowed by that. The Graph client talks to a small in-test Graph (the client's own `fetch` option), because the
// shared fake (test/support/meta-graph-fake.ts) can list only forms it also serves leads for. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  createGraphLeadAds,
  createSimulatedLeadAds,
  type LeadAdsChannel,
} from '../src/platform/leadads/index.ts';

type FormBehaviour = 'ok' | 'stale' | 'no_permission' | 'dead_token';
const VERSION = 'v27.0';
const PAGE = '1690001';

const error = (status: number, code: number, subcode?: number) =>
  new Response(
    JSON.stringify({
      error: {
        message: 'synthetic',
        type: 'OAuthException',
        code,
        ...(subcode ? { error_subcode: subcode } : {}),
      },
    }),
    { status, headers: { 'content-type': 'application/json' } },
  );
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** A Graph with one Page: `forms` lists them in order; each form's leads answer as its behaviour says. */
function graphWith(forms: { id: string; leads: FormBehaviour }[], opts: { pageKnown?: boolean } = {}) {
  const requests: string[] = [];
  const fetch = async (input: URL | string): Promise<Response> => {
    const url = new URL(String(input));
    requests.push(`${url.pathname}${url.search}`);
    const [version, id, edge] = url.pathname.split('/').filter(Boolean);
    if (version !== VERSION || !id) return error(400, 100);
    if (edge === 'leadgen_forms') {
      if (id !== PAGE || opts.pageKnown === false) return error(400, 100, 33); // an unknown Page
      const start = Number(url.searchParams.get('after') ?? '0') || 0;
      const size = Math.min(Number(url.searchParams.get('limit') ?? '25') || 25, 25);
      const data = forms.slice(start, start + size).map((f) => ({ id: f.id }));
      const more = start + size < forms.length;
      return json({
        data,
        paging: {
          cursors: { before: String(start), after: String(start + size) },
          ...(more ? { next: `https://graph.example.invalid/next?after=${start + size}` } : {}),
        },
      });
    }
    if (edge === 'leads') {
      const form = forms.find((f) => f.id === id);
      if (!form) return error(400, 100, 33);
      if (form.leads === 'stale') return error(400, 100, 33); // listed, but nothing readable behind it
      if (form.leads === 'no_permission') return error(403, 200); // Leads Access Manager refuses the token
      if (form.leads === 'dead_token') return error(400, 190);
      return json({ data: [], paging: {} });
    }
    return error(400, 100);
  };
  const channel = createGraphLeadAds({
    version: VERSION,
    appId: '7770001',
    token: async () => 'EAAsynthetic-lead-access-token-not-real',
    clock: new TestClock('2026-01-15T08:00:00Z'),
    baseUrl: 'http://127.0.0.1:9', // never reached: every call goes through `fetch`
    fetch: fetch as typeof globalThis.fetch,
  });
  return { channel, requests };
}
const outcome = async (p: Promise<boolean>): Promise<boolean | string> =>
  p.then(
    (v) => v,
    (e: { code?: string }) => `throws ${e.code}`,
  );

describe('checkLeadAccess on the Graph client', () => {
  it('a STALE first form does not make a real Page "not found": the next form is tried (M5-02 review condition c)', async () => {
    const { channel } = graphWith([
      { id: '2690001', leads: 'stale' },
      { id: '2690002', leads: 'ok' },
    ]);
    expect(await outcome(channel.checkLeadAccess(PAGE))).toBe(true);
  });

  it('several stale forms before a readable one still give true', async () => {
    const { channel } = graphWith([
      { id: '2690011', leads: 'stale' },
      { id: '2690012', leads: 'stale' },
      { id: '2690013', leads: 'ok' },
    ]);
    expect(await outcome(channel.checkLeadAccess(PAGE))).toBe(true);
  });

  it('control: a readable first form, and a Page with no form yet, are true', async () => {
    expect(await outcome(graphWith([{ id: '2690021', leads: 'ok' }]).channel.checkLeadAccess(PAGE))).toBe(
      true,
    );
    expect(await outcome(graphWith([]).channel.checkLeadAccess(PAGE))).toBe(true);
  });

  it('a real refusal is still false, even behind a stale form (the fix must not turn every refusal into true)', async () => {
    expect(
      await outcome(graphWith([{ id: '2690031', leads: 'no_permission' }]).channel.checkLeadAccess(PAGE)),
    ).toBe(false);
    expect(
      await outcome(
        graphWith([
          { id: '2690032', leads: 'stale' },
          { id: '2690033', leads: 'no_permission' },
        ]).channel.checkLeadAccess(PAGE),
      ),
    ).toBe(false);
  });

  it('an unknown Page stays not_found, and a dead token stays auth_failed (neither is swallowed by trying the next form)', async () => {
    expect(
      await outcome(
        graphWith([{ id: '2690041', leads: 'ok' }], { pageKnown: false }).channel.checkLeadAccess(PAGE),
      ),
    ).toBe('throws not_found');
    expect(
      await outcome(
        graphWith([
          { id: '2690042', leads: 'dead_token' },
          { id: '2690043', leads: 'ok' },
        ]).channel.checkLeadAccess(PAGE),
      ),
    ).toBe('throws auth_failed');
  });
});

describe('checkLeadAccess on the simulator', () => {
  // The simulator answers from its Page table and never reads a form's leads, so a stale first form cannot be built in
  // it: these pass today and say what the simulator promises (the connect tests rely on exactly this).
  const sim = (): { channel: LeadAdsChannel; revoke: () => void } => {
    const s = createSimulatedLeadAds({ clock: new TestClock('2026-01-15T08:00:00Z') });
    s.controls.addForm({ pageId: PAGE, formId: '2690051' });
    s.controls.addForm({ pageId: PAGE, formId: '2690052' });
    return { channel: s.channel, revoke: () => s.controls.revokeAccess(PAGE) };
  };
  it('true with access, false when revoked, not_found for an unknown Page', async () => {
    const a = sim();
    expect(await outcome(a.channel.checkLeadAccess(PAGE))).toBe(true);
    expect(await outcome(a.channel.checkLeadAccess('1699999'))).toBe('throws not_found');
    a.revoke();
    expect(await outcome(a.channel.checkLeadAccess(PAGE))).toBe(false);
  });
});
