// The LeadAdsChannel contract (M5-02). The same cases run on the simulator and on the Graph client over a local fake
// that speaks Meta's wire names (test/support/meta-graph-fake.ts). Synthetic data only.
import { expect } from 'vitest';
import {
  type FormQuestion,
  type FormStatus,
  type Lead,
  type LeadAdsChannel,
  LeadAdsError,
  type LeadAdsErrorCode,
} from '../../src/platform/leadads/index.ts';

export interface LeadAdsHarness {
  channel: LeadAdsChannel;
  seedForm(f: { pageId: string; formId: string; status?: FormStatus; questions?: FormQuestion[] }): void;
  seedLead(lead: Lead): void;
  revokeAccess(pageId: string): void;
  failAll(code: LeadAdsErrorCode | null): void;
}

export interface LeadAdsCase {
  name: string;
  run(h: LeadAdsHarness): Promise<void>;
}

export const PAGE = '1110001';
export const OTHER_PAGE = '1110002';
export const FORM = '2220001';
export const FORM_2 = '2220002';
export const OTHER_FORM = '2220009';
const T0 = Date.parse('2026-11-23T08:00:00Z');
export const at = (minutes: number): Date => new Date(T0 + minutes * 60_000);

export function lead(id: string, formId: string, minutes: number, over: Partial<Lead> = {}): Lead {
  return {
    leadId: id,
    formId,
    createdAt: at(minutes),
    adId: '3330001',
    adsetId: '4440001',
    campaignId: '5550001',
    isOrganic: false,
    answers: [
      { key: 'full_name', values: ['Synthetic Person'] },
      { key: 'phone_number', values: ['+971500000001'] },
      { key: 'which_clinic', values: ['jumeirah'] },
    ],
    consents: [{ key: 'marketing_optin', checked: true }],
    ...over,
  };
}

async function code(p: Promise<unknown>): Promise<LeadAdsErrorCode | 'no error'> {
  try {
    await p;
    return 'no error';
  } catch (e) {
    if (!(e instanceof LeadAdsError)) throw e;
    // an error carries the code and nothing else: no id, no token, no text from the provider
    expect(e.message).toBe(`leadads: ${e.code}`);
    return e.code;
  }
}

function seedBasic(h: LeadAdsHarness): void {
  h.seedForm({
    pageId: PAGE,
    formId: FORM,
    questions: [
      { key: 'full_name', label: 'Full name', type: 'FULL_NAME' },
      { key: 'which_clinic', label: 'Which clinic?', type: 'CUSTOM' },
    ],
  });
  h.seedForm({ pageId: PAGE, formId: FORM_2, status: 'archived' });
  h.seedForm({ pageId: OTHER_PAGE, formId: OTHER_FORM });
}

export const leadAdsContract: LeadAdsCase[] = [
  {
    name: 'readLead returns answers, consents and attribution exactly as stored',
    async run(h) {
      seedBasic(h);
      const l = lead('9990001', FORM, 5);
      h.seedLead(l);
      expect(await h.channel.readLead('9990001')).toEqual(l);
    },
  },
  {
    name: 'an organic lead has no ad ids and says it is organic',
    async run(h) {
      seedBasic(h);
      h.seedLead(lead('9990002', FORM, 5, { adId: null, adsetId: null, campaignId: null, isOrganic: true }));
      const l = await h.channel.readLead('9990002');
      expect([l.adId, l.adsetId, l.campaignId, l.isOrganic]).toEqual([null, null, null, true]);
    },
  },
  {
    name: 'an unknown lead is not_found',
    async run(h) {
      seedBasic(h);
      expect(await code(h.channel.readLead('9999999'))).toBe('not_found');
    },
  },
  {
    name: "listForms returns every form of the Page (archived too) and none of another Page's",
    async run(h) {
      seedBasic(h);
      const forms = await h.channel.listForms(PAGE);
      expect([...forms].sort((a, b) => a.formId.localeCompare(b.formId))).toEqual([
        { formId: FORM, status: 'active' },
        { formId: FORM_2, status: 'archived' },
      ]);
    },
  },
  {
    name: 'listLeads returns only the leads of that form created strictly after `since`',
    async run(h) {
      seedBasic(h);
      h.seedLead(lead('9990010', FORM, 10));
      h.seedLead(lead('9990011', FORM, 20));
      h.seedLead(lead('9990012', FORM, 30));
      h.seedLead(lead('9990013', FORM_2, 40));
      const page = await h.channel.listLeads({ formId: FORM, since: at(10) });
      expect(page.complete).toBe(true);
      expect(page.leads.map((l) => l.leadId).sort()).toEqual(['9990011', '9990012']);
      expect(page.leads.find((l) => l.leadId === '9990011')).toEqual(lead('9990011', FORM, 20));
    },
  },
  {
    name: 'listLeads on a form with no new leads is empty and complete',
    async run(h) {
      seedBasic(h);
      expect(await h.channel.listLeads({ formId: FORM, since: at(0) })).toEqual({
        leads: [],
        complete: true,
      });
    },
  },
  {
    name: 'formQuestions returns keys, labels and types',
    async run(h) {
      seedBasic(h);
      expect(await h.channel.formQuestions(FORM)).toEqual([
        { key: 'full_name', label: 'Full name', type: 'FULL_NAME' },
        { key: 'which_clinic', label: 'Which clinic?', type: 'CUSTOM' },
      ]);
    },
  },
  {
    name: 'subscribe and unsubscribe are idempotent and pageSubscribed reports them',
    async run(h) {
      seedBasic(h);
      expect(await h.channel.pageSubscribed(PAGE)).toBe(false);
      await h.channel.subscribePage(PAGE);
      await h.channel.subscribePage(PAGE);
      expect(await h.channel.pageSubscribed(PAGE)).toBe(true);
      expect(await h.channel.pageSubscribed(OTHER_PAGE)).toBe(false);
      await h.channel.unsubscribePage(PAGE);
      await h.channel.unsubscribePage(PAGE);
      expect(await h.channel.pageSubscribed(PAGE)).toBe(false);
    },
  },
  {
    name: 'a Page whose access was revoked: no lead access, and reads answer permission_missing',
    async run(h) {
      seedBasic(h);
      h.seedLead(lead('9990020', FORM, 5));
      expect(await h.channel.checkLeadAccess(PAGE)).toBe(true);
      h.revokeAccess(PAGE);
      expect(await h.channel.checkLeadAccess(PAGE)).toBe(false);
      expect(await code(h.channel.listForms(PAGE))).toBe('permission_missing');
      expect(await code(h.channel.readLead('9990020'))).toBe('permission_missing');
      expect(await h.channel.checkLeadAccess(OTHER_PAGE)).toBe(true);
    },
  },
  {
    name: 'a provider outage is unavailable on every operation',
    async run(h) {
      seedBasic(h);
      h.failAll('unavailable');
      const calls: (() => Promise<unknown>)[] = [
        () => h.channel.readLead('9990001'),
        () => h.channel.listForms(PAGE),
        () => h.channel.listLeads({ formId: FORM, since: at(0) }),
        () => h.channel.formQuestions(FORM),
        () => h.channel.subscribePage(PAGE),
        () => h.channel.pageSubscribed(PAGE),
      ];
      for (const call of calls) expect(await code(call())).toBe('unavailable');
    },
  },
  {
    name: 'throttling is rate_limited with a time to try again',
    async run(h) {
      seedBasic(h);
      h.failAll('rate_limited');
      try {
        await h.channel.listForms(PAGE);
        throw new Error('expected rate_limited');
      } catch (e) {
        expect(e).toBeInstanceOf(LeadAdsError);
        expect((e as LeadAdsError).code).toBe('rate_limited');
        expect((e as LeadAdsError).retryAt).toBeInstanceOf(Date);
      }
    },
  },
  {
    name: 'an expired token is auth_failed',
    async run(h) {
      seedBasic(h);
      h.failAll('auth_failed');
      expect(await code(h.channel.listForms(PAGE))).toBe('auth_failed');
    },
  },
];
