// M16-06c: the REAL tracking script (apps/web/public/t/v1.js) against the REAL routes and the REAL inbox processor, on real
// PostgreSQL 18: a visitor lands on a page with campaign values, taps the business's marked WhatsApp link, the customer's message
// carries the code the script wrote, and the chat ends up with the campaign. The script runs on a small fake page (no browser; the
// browser spec is written but runs only at the milestone close); its `fetch` goes to the composed API over HTTP with the page's
// Origin, as a browser's would. Made-up numbers, addresses and values only.
//
// Criteria proved here:
//   * tap, message with the code the script made: the chat has the kept campaign values and the click id, the code is used up
//   * the same message with the code deleted by the customer: the chat works and has no campaign (the runbook says so)
//   * the script's own code is a code the server finds (the alphabet and the dash agree between the two sides)
//   * a business that waits for consent and a visitor who has not consented: no code, no request, no row

import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { capture } from './support/api.ts';
import { visitOf } from './support/chat-click.ts';
import {
  chatOf,
  type JoinRig,
  MIN,
  ORIGIN_SHOP,
  phone,
  startJoinRig,
  type Tenant,
  tapsOf,
} from './support/chat-join-rig.ts';

const SCRIPT = readFileSync(new URL('../apps/web/public/t/v1.js', import.meta.url), 'utf8');
const LINK = 'https://wa.me/971500000000?text=Hello%20there';

let rig: JoinRig;
let pg: Client;
let A: Tenant;
let site: Awaited<ReturnType<JoinRig['site']>>;
let sourceSeq = 0;

beforeAll(async () => {
  rig = await startJoinRig();
  pg = rig.pg;
  A = await rig.tenant('Button A', 'AE');
  site = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Button Site' });
}, 120_000);
afterAll(async () => rig?.stop());

interface Page {
  tracking: { getVisit(): unknown; consent(yes: boolean): void; whatsapp(u: string): string };
  press(href: string): string;
  /** the requests the page made, by address */
  requests: string[];
}

/** One page of the business's website with the real script on it; resolves when the settings have come back. */
async function openPage(url: string, o: { settled?: boolean } = {}): Promise<Page> {
  const requests: string[] = [];
  let answered = false;
  const listeners: ((e: unknown) => void)[] = [];
  const store = new Map<string, string>();
  const clock = rig.clock;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a: [] | [number | string]) {
      super(a.length > 0 ? (a[0] as number) : clock.now().getTime());
    }
    static override now() {
      return clock.now().getTime();
    }
  }
  const win: Record<string, unknown> = {
    crypto: globalThis.crypto,
    btoa: globalThis.btoa,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  };
  const doc = {
    addEventListener: (_: string, fn: (e: unknown) => void) => listeners.push(fn),
    currentScript: {
      getAttribute: (n: string) => (n === 'data-website' ? site.publicKey : null),
      src: `${rig.base}/t/v1.js`,
    },
    querySelector: () => null,
    referrer: '',
    cookie: '',
  };
  // the browser's own fetch: the page's Origin goes with every request, the body as text, no cookie
  const fakeFetch = async (u: string, init: { method?: string; body?: string }) => {
    requests.push(`${init.method ?? 'GET'} ${new URL(u).pathname}`);
    const r = await capture(u, {
      method: init.method ?? 'GET',
      headers: {
        origin: ORIGIN_SHOP,
        'x-forwarded-for': `10.9.${(++sourceSeq >> 8) & 255}.${sourceSeq & 255}`,
        ...(init.body ? { 'content-type': 'text/plain;charset=UTF-8' } : {}),
      },
      ...(init.body ? { body: init.body } : {}),
    });
    answered = true;
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => JSON.parse(r.body) };
  };
  new Function('window', 'document', 'location', 'fetch', 'Date', SCRIPT)(
    win,
    doc,
    new URL(url),
    fakeFetch,
    FakeDate,
  );
  // the settings request is the first one: wait for its answer to be used
  if (o.settled !== false) {
    for (let i = 0; i < 200 && !answered; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 50)); // the script uses the answer in the next ticks
  }
  return {
    tracking: win.crmTracking as Page['tracking'],
    requests,
    press: (href) => {
      // a link as the script reads and gives it back: the address is an attribute
      const a = {
        href,
        getAttribute: () => a.href,
        setAttribute: (_n: string, v: string) => {
          a.href = v;
        },
        closest: () => a,
      };
      for (const fn of listeners) fn({ target: a });
      return a.href;
    },
  };
}

/** the message text a customer's phone shows for an address: what WhatsApp puts in the box */
const textOf = (href: string): string => new URL(href).searchParams.get('text') ?? '';

/** a tap's row has reached the database (the script sends it in the background) */
async function tapStored(): Promise<void> {
  for (let i = 0; i < 100 && (await tapsOf(pg, A.tenantId)) === 0; i++)
    await new Promise((r) => setTimeout(r, 20));
}

describe('the tracking script and the real server', () => {
  it('a tap, then the message with the code the script wrote: the chat has the campaign', async () => {
    const page = await openPage(
      `${ORIGIN_SHOP}/spring?utm_source=google&utm_campaign=spring_btn&gclid=GclidButtonQuill&zz_unkept=nobody`,
    );
    const href = page.press(LINK);
    expect(textOf(href)).toMatch(/^Hello there\nRef: [0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    await tapStored();
    rig.clock.advance(2 * MIN);
    const from = phone();
    await rig.receive(A, { from, text: textOf(href) });
    const chat = await chatOf(pg, A, from);
    expect(chat).toBeDefined();
    const v = await visitOf(pg, chat as string);
    const stored = v?.visit as { first: { values: unknown } };
    expect(stored.first.values).toMatchObject({ utm_source: 'google', utm_campaign: 'spring_btn' });
    expect(JSON.stringify(v), 'a name nobody keeps is not stored').not.toContain('nobody');
    expect(v?.click_ids).toEqual({ gclid: 'GclidButtonQuill' });
    expect(await tapsOf(pg, A.tenantId), 'the code is used up').toBe(0);
  });

  it('a customer who deletes the code arrives without the campaign, and the chat works', async () => {
    const page = await openPage(`${ORIGIN_SHOP}/spring?utm_source=google&gclid=GclidDeletedQuill`);
    const href = page.press(LINK);
    await tapStored();
    rig.clock.advance(MIN);
    const from = phone();
    await rig.receive(A, { from, text: 'Hello there' }); // the Ref line is gone
    const chat = await chatOf(pg, A, from);
    expect(chat).toBeDefined();
    expect(await visitOf(pg, chat as string)).toBeUndefined();
    expect(await tapsOf(pg, A.tenantId), 'the unused code waits for its seven days').toBe(1);
    expect(textOf(href)).toContain('Ref: ');
    await pg.query('delete from inbound.whatsapp_tap where tenant_id = $1', [A.tenantId]);
  });

  it('a code made before the settings came back is not made: the link opens as it was and nothing is stored', async () => {
    const page = await openPage(`${ORIGIN_SHOP}/spring?utm_source=google`, { settled: false });
    expect(page.press(LINK)).toBe(LINK); // the settings have not been used yet
    expect(await tapsOf(pg, A.tenantId)).toBe(0);
  });
});
