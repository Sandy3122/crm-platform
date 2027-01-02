// A local fake of Meta's Graph API for lead ads (M5-02). It speaks the wire names in docs/status/META-LEADADS-FACTS.md:
// `field_data` as `{ name, values }`, `custom_disclaimer_responses` as `{ checkbox_key, is_checked }`, times as
// ISO with a `+0000` offset, cursor paging with a `next` link, Graph error objects with numeric codes, and the
// usage headers. Error texts and answers carry planted values so a test can prove none of them leaks.
// Synthetic values only. Nothing here talks to the network beyond 127.0.0.1.
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type {
  FormQuestion,
  FormStatus,
  Lead,
  LeadAdsChannel,
  LeadAdsErrorCode,
} from '../../src/platform/leadads/index.ts';
import type { LeadAdsHarness } from './leadads-contract.ts';

export const FAKE_VERSION = 'v27.0';
export const FAKE_APP_ID = '7770001';
export const FAKE_TOKEN = 'EAAfake-synthetic-page-token-0001';
export const PLANTED = {
  errorText: 'PLANTED-GRAPH-ERROR-TEXT-xyz-1111',
  fbtrace: 'PLANTED-FBTRACE-xyz-2222',
  extraField: 'PLANTED-EXTRA-FIELD-xyz-3333',
  nextUrl: 'https://PLANTED-NEXT.example.invalid/xyz-4444',
} as const;

interface FakeForm {
  formId: string;
  pageId: string;
  status: FormStatus;
  questions: FormQuestion[];
}

const ERROR_OF: Record<LeadAdsErrorCode, { status: number; code: number; subcode?: number }> = {
  auth_failed: { status: 400, code: 190 },
  permission_missing: { status: 403, code: 200 },
  rate_limited: { status: 400, code: 4 },
  not_found: { status: 400, code: 100, subcode: 33 },
  invalid_request: { status: 400, code: 100 },
  unavailable: { status: 500, code: 2 },
};

const graphTime = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, '+0000');

export class MetaGraphFake {
  baseUrl = '';
  readonly requests: { method: string; url: string; authorization: string | undefined; body: string }[] = [];
  pageSize = 2;
  private server: http.Server | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly forms = new Map<string, FakeForm>();
  private readonly leads = new Map<string, Lead>();
  private readonly pages = new Set<string>();
  private readonly revoked = new Set<string>();
  private readonly subscribed = new Set<string>();
  private failing: LeadAdsErrorCode | null = null;
  /** M15-S111: a single lead read that asks for an ad name fails with this code (a Page token or version without them). */
  refuseAdNames: LeadAdsErrorCode | null = null;
  /** Answer every request with this status and a non-JSON body (a proxy page). */
  htmlStatus: number | null = null;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => {
        body += c.toString('utf8');
      });
      req.on('end', () => this.handle(req, res, body));
    });
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((r) => this.server?.listen(0, '127.0.0.1', r));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server?.close(() => r()));
  }

  /** Every request fails with this code until called again with null. */
  failAll(c: LeadAdsErrorCode | null): void {
    this.failing = c;
  }

  harness(channel: LeadAdsChannel): LeadAdsHarness {
    return {
      channel,
      seedForm: ({ pageId, formId, status = 'active', questions = [] }) => {
        this.pages.add(pageId);
        this.forms.set(formId, { formId, pageId, status, questions });
      },
      seedLead: (l) => {
        this.leads.set(l.leadId, l);
      },
      revokeAccess: (p) => {
        this.revoked.add(p);
      },
      failAll: (c) => {
        this.failing = c;
      },
    };
  }

  private send(
    res: http.ServerResponse,
    status: number,
    json: unknown,
    headers: Record<string, string> = {},
  ): true {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(json));
    return true;
  }
  private fail(res: http.ServerResponse, c: LeadAdsErrorCode): true {
    const e = ERROR_OF[c];
    const headers: Record<string, string> =
      c === 'rate_limited'
        ? {
            'x-business-use-case-usage': JSON.stringify({
              [FAKE_APP_ID]: [{ type: 'pages', call_count: 100, estimated_time_to_regain_access: 7 }],
            }),
          }
        : {};
    return this.send(
      res,
      e.status,
      {
        error: {
          message: `${PLANTED.errorText} ${FAKE_TOKEN}`,
          type: 'OAuthException',
          code: e.code,
          ...(e.subcode ? { error_subcode: e.subcode } : {}),
          fbtrace_id: PLANTED.fbtrace,
        },
      },
      headers,
    );
  }

  /** Like Graph: only the fields asked for (plus a planted extra), so a client that forgets one gets nothing for it. */
  private wireLead(l: Lead, fieldsParam: string | null): Record<string, unknown> {
    const asked = new Set((fieldsParam ?? 'id').split(',').map((f) => f.trim()));
    const all: Record<string, unknown> = {
      id: l.leadId,
      created_time: graphTime(l.createdAt),
      form_id: l.formId,
      ...(l.adId ? { ad_id: l.adId } : {}),
      ...(l.adsetId ? { adset_id: l.adsetId } : {}),
      ...(l.campaignId ? { campaign_id: l.campaignId } : {}),
      // M15-S111: the names as Graph sends them (the client trims and checks them)
      ...(l.campaignName ? { campaign_name: l.campaignName } : {}),
      ...(l.adsetName ? { adset_name: l.adsetName } : {}),
      ...(l.adName ? { ad_name: l.adName } : {}),
      ...(l.isOrganic === null ? {} : { is_organic: l.isOrganic }),
      field_data: l.answers.map((a) => ({ name: a.key, values: a.values })),
      custom_disclaimer_responses: l.consents.map((c) => ({
        checkbox_key: c.key,
        is_checked: c.checked ? '1' : '0',
      })),
    };
    const out: Record<string, unknown> = { partner_secret: PLANTED.extraField };
    for (const [k, v] of Object.entries(all)) if (asked.has(k)) out[k] = v;
    return out;
  }

  /** Make every list answer drop its cursors while still saying there is a next page. */
  dropCursors = false;
  /** Pages whose forms can be read but whose leads cannot (Leads Access Manager). */
  readonly leadsRefused = new Set<string>();
  /** Subscribe and unsubscribe answer 200 with `{ success: false }`. */
  successFalse = false;
  /** Raw items added to every lead list as they are (a malformed item from the provider). */
  readonly extraListItems: unknown[] = [];

  /** Cursor paging: the cursor is the start index; `next` is a full URL the client must not follow. */
  private paged(res: http.ServerResponse, items: unknown[], url: URL): true {
    const start = Number(url.searchParams.get('after') ?? '0') || 0;
    const size = Math.min(Number(url.searchParams.get('limit') ?? this.pageSize), this.pageSize);
    const data = items.slice(start, start + size);
    const more = start + size < items.length;
    return this.send(res, 200, {
      data,
      paging: {
        ...(this.dropCursors ? {} : { cursors: { before: String(start), after: String(start + size) } }),
        ...(more ? { next: `${PLANTED.nextUrl}?after=${start + size}` } : {}),
      },
    });
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, body: string): true {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const authorization = req.headers.authorization;
    this.requests.push({ method: req.method ?? '', url: url.toString(), authorization, body });
    if (this.htmlStatus !== null) {
      res.writeHead(this.htmlStatus, { 'content-type': 'text/html' });
      res.end(`<html>${PLANTED.errorText}</html>`);
      return true;
    }
    if (this.failing) return this.fail(res, this.failing);
    if (authorization !== `Bearer ${FAKE_TOKEN}`) return this.fail(res, 'auth_failed');
    res.setHeader('x-app-usage', JSON.stringify({ call_count: 12, total_time: 3, total_cputime: 4 }));
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== FAKE_VERSION) return this.fail(res, 'invalid_request');
    const [, id, edge] = parts;
    if (!id) return this.fail(res, 'invalid_request');
    const pageOk = (p: string): LeadAdsErrorCode | null =>
      !this.pages.has(p) ? 'not_found' : this.revoked.has(p) ? 'permission_missing' : null;

    if (edge === 'leadgen_forms' && req.method === 'GET') {
      const bad = pageOk(id);
      if (bad) return this.fail(res, bad);
      const forms = [...this.forms.values()]
        .filter((f) => f.pageId === id)
        .map((f) => {
          // only the fields asked for, as Graph does (status included only when asked)
          const asked = new Set((url.searchParams.get('fields') ?? 'id').split(','));
          return {
            id: f.formId,
            ...(asked.has('status')
              ? { status: f.status === 'active' ? 'ACTIVE' : f.status === 'archived' ? 'ARCHIVED' : 'DRAFT' }
              : {}),
            name: PLANTED.extraField,
          };
        });
      return this.paged(res, forms, url);
    }
    if (edge === 'subscribed_apps') {
      const bad = pageOk(id);
      if (bad) return this.fail(res, bad);
      if (req.method === 'POST') {
        if (new URLSearchParams(body).get('subscribed_fields') !== 'leadgen')
          return this.fail(res, 'invalid_request');
        if (this.successFalse) return this.send(res, 200, { success: false });
        this.subscribed.add(id);
        return this.send(res, 200, { success: true });
      }
      if (req.method === 'DELETE') {
        if (this.successFalse) return this.send(res, 200, { success: false });
        this.subscribed.delete(id);
        return this.send(res, 200, { success: true });
      }
      return this.send(res, 200, {
        data: [
          { id: '7779999', name: 'another app', subscribed_fields: ['leadgen'] },
          ...(this.subscribed.has(id)
            ? [{ id: FAKE_APP_ID, name: 'crm', subscribed_fields: ['leadgen', 'feed'] }]
            : []),
        ],
      });
    }
    if (edge === 'leads' && req.method === 'GET') {
      const form = this.forms.get(id);
      if (!form) return this.fail(res, 'not_found');
      const bad = pageOk(form.pageId);
      if (bad) return this.fail(res, bad);
      if (this.leadsRefused.has(form.pageId)) return this.fail(res, 'permission_missing');
      // a filter the fake does not know is refused, as Graph refuses an unknown field or operator
      const tests: ((t: number) => boolean)[] = [];
      try {
        const f = JSON.parse(url.searchParams.get('filtering') ?? '[]') as unknown;
        if (!Array.isArray(f)) return this.fail(res, 'invalid_request');
        for (const x of f as { field?: unknown; operator?: unknown; value?: unknown }[]) {
          const v = x.value;
          if (x.field !== 'time_created' || typeof v !== 'number') return this.fail(res, 'invalid_request');
          if (x.operator === 'GREATER_THAN') tests.push((t) => t > v);
          else if (x.operator === 'GREATER_THAN_OR_EQUAL') tests.push((t) => t >= v);
          else if (x.operator === 'LESS_THAN') tests.push((t) => t < v);
          else return this.fail(res, 'invalid_request');
        }
      } catch {
        return this.fail(res, 'invalid_request');
      }
      const fields = url.searchParams.get('fields');
      const items: unknown[] = [...this.leads.values()]
        .filter((l) => l.formId === id && tests.every((t) => t(Math.floor(l.createdAt.getTime() / 1000))))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((l) => this.wireLead(l, fields));
      items.push(...this.extraListItems);
      return this.paged(res, items, url);
    }
    if (edge === undefined && req.method === 'GET') {
      const fields = url.searchParams.get('fields') ?? '';
      const l = this.leads.get(id);
      if (l) {
        const form = this.forms.get(l.formId);
        const bad = form ? pageOk(form.pageId) : 'not_found';
        if (bad) return this.fail(res, bad);
        if (this.refuseAdNames && /(^|,)(campaign_name|adset_name|ad_name)(,|$)/.test(fields))
          return this.fail(res, this.refuseAdNames);
        return this.send(res, 200, this.wireLead(l, url.searchParams.get('fields')));
      }
      const form = this.forms.get(id);
      if (form && fields.includes('questions')) {
        const bad = pageOk(form.pageId);
        if (bad) return this.fail(res, bad);
        return this.send(res, 200, {
          id: form.formId,
          questions: form.questions.map((q) => ({
            key: q.key,
            label: q.label,
            type: q.type,
            id: PLANTED.extraField,
          })),
        });
      }
      return this.fail(res, 'not_found');
    }
    return this.fail(res, 'invalid_request');
  }
}
