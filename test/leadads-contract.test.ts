// M5-02: the LeadAdsChannel contract on the simulator and on the Graph client over a local fake of Meta's API, the
// Graph client's own rules (token only in a header, whitelist parsing, no paging link followed, a page cap), and
// mutation checks: the contract is trusted only after it fails on a deliberately broken channel.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  classifyGraphError,
  createGraphLeadAds,
  createSimulatedLeadAds,
  type GraphOptions,
  graphLeadAdsFromSecret,
  type LeadAdsChannel,
  LeadAdsError,
  parseGraphTime,
} from '../src/platform/leadads/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import {
  at,
  FORM,
  type LeadAdsCase,
  type LeadAdsHarness,
  lead,
  leadAdsContract,
  PAGE,
} from './support/leadads-contract.ts';
import { FAKE_APP_ID, FAKE_TOKEN, FAKE_VERSION, MetaGraphFake, PLANTED } from './support/meta-graph-fake.ts';
import { SOME_TENANT } from './support/secrets.ts';

function simHarness(wrap?: (c: LeadAdsChannel) => LeadAdsChannel): LeadAdsHarness {
  const sim = createSimulatedLeadAds({ clock: new TestClock() });
  return {
    channel: wrap ? wrap(sim.channel) : sim.channel,
    seedForm: sim.controls.addForm,
    seedLead: sim.controls.addLead,
    revokeAccess: sim.controls.revokeAccess,
    failAll: sim.controls.failAll,
  };
}

describe('LeadAdsChannel contract: simulator', () => {
  for (const c of leadAdsContract) it(c.name, async () => c.run(simHarness()));
});

let fake: MetaGraphFake;
beforeEach(async () => {
  fake = new MetaGraphFake();
  await fake.start();
});
afterEach(async () => fake.stop());

const graph = (over: Partial<GraphOptions> = {}): LeadAdsChannel =>
  createGraphLeadAds({
    version: FAKE_VERSION,
    appId: FAKE_APP_ID,
    token: async () => FAKE_TOKEN,
    clock: new TestClock(),
    baseUrl: fake.baseUrl,
    ...over,
  });

describe('LeadAdsChannel contract: Graph client over the fake', () => {
  for (const c of leadAdsContract) it(c.name, async () => c.run(fake.harness(graph())));
});

describe('Graph client rules', () => {
  it('the token travels only in the Authorization header, never in a URL; paging links are not followed', async () => {
    const h = fake.harness(graph());
    h.seedForm({ pageId: PAGE, formId: FORM });
    for (let i = 0; i < 5; i += 1) h.seedLead(lead(`999000${i}`, FORM, 10 + i));
    const page = await h.channel.listLeads({ formId: FORM, since: at(0) });
    expect(page).toMatchObject({ complete: true });
    expect(page.leads.map((l) => l.leadId).sort()).toEqual([
      '9990000',
      '9990001',
      '9990002',
      '9990003',
      '9990004',
    ]);
    expect(fake.requests.length).toBe(3); // page size 2 in the fake: three pages, each asked with our own URL
    for (const r of fake.requests) {
      expect(new URL(r.url).host).toBe('127.0.0.1');
      expect(r.url).not.toContain(FAKE_TOKEN);
      expect(r.url).not.toContain('PLANTED');
      expect(r.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    }
  });

  it('no planted value from an answer or an error text reaches a return value or an error', async () => {
    const h = fake.harness(graph());
    h.seedForm({ pageId: PAGE, formId: FORM, questions: [{ key: 'q', label: 'Q', type: 'CUSTOM' }] });
    h.seedLead(lead('9990100', FORM, 5));
    const out = JSON.stringify([
      await h.channel.readLead('9990100'),
      await h.channel.listForms(PAGE),
      await h.channel.listLeads({ formId: FORM, since: at(0) }),
      await h.channel.formQuestions(FORM),
    ]);
    expect(out).not.toContain('PLANTED');
    fake.failAll('permission_missing');
    try {
      await h.channel.readLead('9990100');
      expect.unreachable('the read should fail');
    } catch (e) {
      expect(e).toBeInstanceOf(LeadAdsError);
      const all = JSON.stringify({ m: (e as Error).message, s: (e as Error).stack, e });
      for (const p of [...Object.values(PLANTED), FAKE_TOKEN, '9990100']) expect(all).not.toContain(p);
    }
  });

  it('a list that does not end within the page cap: leads say incomplete, forms are refused', async () => {
    const h = fake.harness(graph({ maxPages: 3 }));
    for (let i = 0; i < 7; i += 1) h.seedForm({ pageId: PAGE, formId: `222010${i}` });
    for (let i = 0; i < 7; i += 1) h.seedLead(lead(`999020${i}`, '2220100', 10 + i));
    const page = await h.channel.listLeads({ formId: '2220100', since: at(0) });
    expect(page.complete).toBe(false);
    expect(page.leads.length).toBe(6);
    await expect(h.channel.listForms(PAGE)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('a `next` link without a usable cursor is incomplete, never a short list that looks complete', async () => {
    const h = fake.harness(graph());
    for (let i = 0; i < 4; i += 1) h.seedForm({ pageId: PAGE, formId: `222030${i}` });
    for (let i = 0; i < 4; i += 1) h.seedLead(lead(`999030${i}`, '2220300', 10 + i));
    fake.dropCursors = true;
    expect(await h.channel.listLeads({ formId: '2220300', since: at(0) })).toMatchObject({ complete: false });
    await expect(h.channel.listForms(PAGE)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('lists ask for pointer fields only; a single read asks for the answers and the consent boxes', async () => {
    const h = fake.harness(graph());
    h.seedForm({ pageId: PAGE, formId: FORM });
    h.seedLead(lead('9990400', FORM, 5));
    await h.channel.listLeads({ formId: FORM, since: at(0) });
    await h.channel.readLead('9990400');
    const [list, read] = fake.requests.map((r) => new URL(r.url).searchParams);
    expect(list?.get('fields')).toBe('id,created_time,form_id,ad_id');
    expect(JSON.parse(list?.get('filtering') ?? '[]')).toEqual([
      { field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(at(0).getTime() / 1000) },
    ]);
    expect(read?.get('fields')?.split(',')).toEqual(
      expect.arrayContaining([
        'field_data',
        'custom_disclaimer_responses',
        'ad_id',
        'form_id',
        'created_time',
      ]),
    );
  });

  it('M15-S111: a single read asks for the campaign, ad set and ad names in the same call and keeps them trimmed; a name over 400 characters is left out', async () => {
    const h = fake.harness(graph());
    h.seedForm({ pageId: PAGE, formId: FORM });
    h.seedLead({
      ...lead('9990410', FORM, 5),
      campaignName: '  Synthetic Spring Campaign ',
      adsetName: 'Synthetic Ad Set',
      adName: 'x'.repeat(401),
    });
    const got = await h.channel.readLead('9990410');
    expect(fake.requests.length, 'one call, no extra read for the names').toBe(1);
    const asked = new URL(fake.requests[0]?.url ?? '').searchParams.get('fields')?.split(',');
    expect(asked).toEqual(expect.arrayContaining(['campaign_name', 'adset_name', 'ad_name']));
    expect(got).toMatchObject({
      campaignName: 'Synthetic Spring Campaign',
      adsetName: 'Synthetic Ad Set',
    });
    expect(got).not.toHaveProperty('adName');
  });

  it.each([
    ['a permission error (#200)', 'permission_missing'],
    ['an unknown field (#100)', 'invalid_request'],
  ] as const)(
    'M15-S111: a read refused for the ad names with %s is asked once more without them; the lead comes in with its ids only',
    async (_what, code) => {
      const refused: string[] = [];
      const h = fake.harness(graph({ onAdNamesRefused: (c) => refused.push(c) }));
      h.seedForm({ pageId: PAGE, formId: FORM });
      h.seedLead({
        ...lead('9990420', FORM, 5),
        adId: '1200000000000001',
        campaignId: '1200000000000003',
        campaignName: 'Synthetic Refused Campaign',
      });
      fake.refuseAdNames = code;
      const got = await h.channel.readLead('9990420');
      expect(fake.requests.length, 'the first read and one more').toBe(2);
      const second = new URL(fake.requests[1]?.url ?? '').searchParams.get('fields')?.split(',') ?? [];
      expect(second).not.toEqual(expect.arrayContaining(['campaign_name']));
      expect(second).toEqual(expect.arrayContaining(['ad_id', 'campaign_id', 'field_data']));
      expect(got).toMatchObject({
        leadId: '9990420',
        adId: '1200000000000001',
        campaignId: '1200000000000003',
      });
      expect(got).not.toHaveProperty('campaignName');
      expect(refused, 'the code only, once').toEqual([code]);
    },
  );

  it('M15-S111: a lead read refused without the names too is refused, after one more call only', async () => {
    const h = fake.harness(graph());
    h.seedForm({ pageId: PAGE, formId: FORM });
    h.seedLead(lead('9990430', FORM, 5));
    fake.failAll('permission_missing');
    await expect(h.channel.readLead('9990430')).rejects.toMatchObject({ code: 'permission_missing' });
    expect(fake.requests.length).toBe(2);
  });

  it('forms readable but leads refused (Leads Access Manager) is "no lead access"', async () => {
    const h = fake.harness(graph());
    h.seedForm({ pageId: PAGE, formId: FORM });
    expect(await h.channel.checkLeadAccess(PAGE)).toBe(true);
    fake.leadsRefused.add(PAGE);
    expect(await h.channel.checkLeadAccess(PAGE)).toBe(false);
    expect(await h.channel.listForms(PAGE)).toEqual([{ formId: FORM, status: 'active' }]);
  });

  it('a malformed list item is skipped and counted; it does not stop the other leads', async () => {
    const h = fake.harness(graph());
    h.seedForm({ pageId: PAGE, formId: FORM });
    h.seedLead(lead('9990500', FORM, 5));
    fake.extraListItems.push(
      { id: '9990501' },
      { created_time: 'x' },
      { id: '9990502', created_time: '2026-11-23T08:30:00+0000', form_id: '2229999' },
    );
    const page = await h.channel.listLeads({ formId: FORM, since: at(0) });
    expect(page.leads.map((l) => l.leadId)).toEqual(['9990500']);
    expect(page.skipped).toBe(3);
    expect(page.complete).toBe(true);
  });

  it('a list asked after its deadline makes no request and does not read the secret', async () => {
    const clock = new TestClock();
    let tokenReads = 0;
    const h = fake.harness(
      graph({
        clock,
        token: async () => {
          tokenReads += 1;
          return FAKE_TOKEN;
        },
      }),
    );
    h.seedForm({ pageId: PAGE, formId: FORM });
    await expect(
      h.channel.listLeads({ formId: FORM, since: at(0), deadline: clock.now() }),
    ).rejects.toMatchObject({
      code: 'unavailable',
    });
    await expect(h.channel.listForms(PAGE, { deadline: clock.now() })).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(fake.requests).toEqual([]);
    expect(tokenReads).toBe(0);
  });

  it('a subscribe or unsubscribe answered with success false is not taken as done', async () => {
    const h = fake.harness(graph());
    h.seedForm({ pageId: PAGE, formId: FORM });
    fake.successFalse = true;
    await expect(h.channel.subscribePage(PAGE)).rejects.toMatchObject({ code: 'unavailable' });
    await expect(h.channel.unsubscribePage(PAGE)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('a lead created in the same second as `since` but before it is not returned', async () => {
    const h = fake.harness(graph());
    h.seedForm({ pageId: PAGE, formId: FORM });
    h.seedLead(lead('9990300', FORM, 10));
    const since = new Date(at(10).getTime() + 500); // half a second after the lead
    expect((await h.channel.listLeads({ formId: FORM, since })).leads).toEqual([]);
  });

  it('a non-JSON error answer is classified by its status; a non-JSON success is unavailable', async () => {
    const c = graph();
    fake.htmlStatus = 404;
    await expect(c.readLead('9990001')).rejects.toMatchObject({ code: 'not_found' });
    fake.htmlStatus = 502;
    await expect(c.readLead('9990001')).rejects.toMatchObject({ code: 'unavailable' });
    fake.htmlStatus = 200;
    await expect(c.readLead('9990001')).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('rate limiting gives a retry time from the business use case header', async () => {
    const clock = new TestClock();
    const c = graph({ clock });
    fake.failAll('rate_limited');
    const e = await c.listForms(PAGE).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LeadAdsError);
    expect((e as LeadAdsError).retryAt?.getTime()).toBe(clock.now().getTime() + 7 * 60_000);
  });

  it('usage is reported to the observer; an observer that throws changes nothing', async () => {
    const seen: number[] = [];
    const h = fake.harness(graph({ onUsage: ({ percent }) => seen.push(percent) }));
    h.seedForm({ pageId: PAGE, formId: FORM });
    await h.channel.listForms(PAGE);
    expect(seen).toEqual([12]);
    const h2 = fake.harness(
      graph({
        onUsage: () => {
          throw new Error('observer broke');
        },
      }),
    );
    expect(await h2.channel.listForms(PAGE)).toEqual([{ formId: FORM, status: 'active' }]);
  });

  it('an id that is not a Graph id is refused before any request', async () => {
    const c = graph();
    for (const bad of ['../me', '1/leads', '', 'x'.repeat(65), '1?access_token=x'])
      await expect(c.readLead(bad)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fake.requests).toEqual([]);
  });

  it('only https (or the local machine) is accepted as a base address; the version and app id are checked', () => {
    expect(() => graph({ baseUrl: 'http://graph.example.invalid' })).toThrow(/https/);
    expect(() => graph({ version: '27' })).toThrow(/version/);
    expect(() => graph({ appId: 'not an id' })).toThrow(/app id/);
  });

  it('a token that cannot be read is auth_failed and nothing is asked', async () => {
    const c = graph({
      token: async () => {
        throw new Error('store down');
      },
    });
    await expect(c.listForms(PAGE)).rejects.toMatchObject({ code: 'auth_failed' });
    expect(fake.requests).toEqual([]);
  });

  it('the secret-store variant reads the token on each call', async () => {
    const secrets = new InMemorySecretStore();
    const ref = await secrets.put(SOME_TENANT, 'meta_page_token', FAKE_TOKEN);
    const h = fake.harness(
      graphLeadAdsFromSecret(secrets, ref, {
        version: FAKE_VERSION,
        appId: FAKE_APP_ID,
        clock: new TestClock(),
        baseUrl: fake.baseUrl,
      }),
    );
    h.seedForm({ pageId: PAGE, formId: FORM });
    expect(await h.channel.checkLeadAccess(PAGE)).toBe(true);
  });

  it('Graph times and error codes are read as documented', () => {
    expect(parseGraphTime('2026-11-23T10:00:00+0000')?.toISOString()).toBe('2026-11-23T10:00:00.000Z');
    expect(parseGraphTime(1_440_120_384)?.toISOString()).toBe('2015-08-21T01:26:24.000Z');
    expect(parseGraphTime('yesterday')).toBeUndefined();
    expect(classifyGraphError(400, 190, undefined)).toBe('auth_failed');
    expect(classifyGraphError(400, 200, undefined)).toBe('permission_missing');
    expect(classifyGraphError(400, 17, undefined)).toBe('rate_limited');
    expect(classifyGraphError(400, 341, undefined)).toBe('rate_limited');
    expect(classifyGraphError(400, 80004, undefined)).toBe('rate_limited');
    expect(classifyGraphError(400, 100, 33)).toBe('not_found');
    expect(classifyGraphError(400, 100, undefined)).toBe('invalid_request');
    expect(classifyGraphError(503, undefined, undefined)).toBe('unavailable');
  });
});

describe('the contract fails on a broken channel (mutation checks)', () => {
  const named = (part: string): LeadAdsCase => {
    const c = leadAdsContract.find((x) => x.name.includes(part));
    if (!c) throw new Error(`no contract case containing: ${part}`);
    return c;
  };
  const fails = async (c: LeadAdsCase, h: LeadAdsHarness) =>
    c.run(h).then(
      () => false,
      () => true,
    );

  it('a list that ignores `since` is caught', async () => {
    const h = simHarness((c) => ({
      ...c,
      listLeads: ({ formId }) => c.listLeads({ formId, since: new Date(0) }),
    }));
    expect(await fails(named('strictly after'), h)).toBe(true);
  });
  it('a lead read that drops the consent checkboxes is caught', async () => {
    const h = simHarness((c) => ({
      ...c,
      readLead: async (id) => ({ ...(await c.readLead(id)), consents: [] }),
    }));
    expect(await fails(named('exactly as stored'), h)).toBe(true);
  });
  it('a subscribe that is not idempotent is caught', async () => {
    let n = 0;
    const h = simHarness((c) => ({
      ...c,
      subscribePage: async (p) => {
        n += 1;
        if (n > 1) throw new LeadAdsError('invalid_request');
        return c.subscribePage(p);
      },
    }));
    expect(await fails(named('idempotent'), h)).toBe(true);
  });
  it('an error that quotes the id is caught', async () => {
    const h = simHarness((c) => ({
      ...c,
      readLead: async (id) =>
        c.readLead(id).catch((e: LeadAdsError) => {
          const leaky = new LeadAdsError(e.code);
          leaky.message = `leadads: ${e.code} for ${id}`;
          throw leaky;
        }),
    }));
    expect(await fails(named('unknown lead'), h)).toBe(true);
  });
  it('a lead-access check that says yes after revocation is caught', async () => {
    const h = simHarness((c) => ({ ...c, checkLeadAccess: async () => true }));
    expect(await fails(named('revoked'), h)).toBe(true);
  });
});
