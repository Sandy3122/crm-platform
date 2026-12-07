// The lead ads simulator (M5-02): an in-memory Meta with Pages, forms and leads, used by tests and by local
// development until the platform's Meta app passes App Review (TASKS-M5 owner item 3). It obeys the same contract as
// the Graph client (test/support/leadads-contract.ts). Synthetic data only.
import type { Clock } from '../clock/index.ts';
import { LeadAdsError, type LeadAdsErrorCode } from './errors.ts';
import type { FormQuestion, FormStatus, Lead, LeadAdsChannel, LeadForm, LeadPage } from './types.ts';

interface SimForm {
  formId: string;
  pageId: string;
  status: FormStatus;
  questions: FormQuestion[];
}

export interface SimulatorOptions {
  readonly clock: Clock;
  /** A list of leads stops after this many and says it is incomplete (the Graph client's page cap). */
  readonly maxLeadsPerList?: number;
}

export interface SimulatorControls {
  addPage(pageId: string): void;
  addForm(f: { pageId: string; formId: string; status?: FormStatus; questions?: FormQuestion[] }): void;
  addLead(lead: Lead): void;
  /** The token loses access to this Page (a Page admin removed the app or the permission). */
  revokeAccess(pageId: string): void;
  /** Every call fails with this code until called again with null. */
  failAll(code: LeadAdsErrorCode | null): void;
  /** The next call fails with this code. */
  failNext(code: LeadAdsErrorCode): void;
  isSubscribed(pageId: string): boolean;
  /** An ad's display name as Meta would answer it (M7-15: names are read at report time). */
  setAdName(adId: string, name: string): void;
  /** How many calls reached the simulator (a cached or skipped call does not count). */
  calls(): number;
}

export function createSimulatedLeadAds(opts: SimulatorOptions): {
  channel: LeadAdsChannel;
  controls: SimulatorControls;
} {
  const pages = new Set<string>();
  const revoked = new Set<string>();
  const subscribed = new Set<string>();
  const forms = new Map<string, SimForm>();
  const leads = new Map<string, Lead>();
  let failing: LeadAdsErrorCode | null = null;
  let failOnce: LeadAdsErrorCode | null = null;
  const adNameOf = new Map<string, string>();
  let callCount = 0;

  function gate(): void {
    callCount += 1;
    if (failOnce) {
      const c = failOnce;
      failOnce = null;
      throw new LeadAdsError(
        c,
        c === 'rate_limited' ? { retryAt: new Date(opts.clock.now().getTime() + 60_000) } : {},
      );
    }
    if (failing)
      throw new LeadAdsError(
        failing,
        failing === 'rate_limited' ? { retryAt: new Date(opts.clock.now().getTime() + 60_000) } : {},
      );
  }
  function page(pageId: string): void {
    if (!pages.has(pageId)) throw new LeadAdsError('not_found');
    if (revoked.has(pageId)) throw new LeadAdsError('permission_missing');
  }
  function form(formId: string): SimForm {
    const f = forms.get(formId);
    if (!f) throw new LeadAdsError('not_found');
    page(f.pageId);
    return f;
  }
  const copyLead = (l: Lead): Lead => ({
    ...l,
    answers: l.answers.map((a) => ({ key: a.key, values: [...a.values] })),
    consents: l.consents.map((c) => ({ ...c })),
  });

  const channel: LeadAdsChannel = {
    async readLead(leadId) {
      gate();
      const l = leads.get(leadId);
      if (!l) throw new LeadAdsError('not_found');
      form(l.formId);
      return copyLead(l);
    },
    async listForms(pageId, o) {
      gate();
      if (o?.deadline && opts.clock.now().getTime() >= o.deadline.getTime())
        throw new LeadAdsError('unavailable');
      page(pageId);
      return [...forms.values()]
        .filter((f) => f.pageId === pageId)
        .map((f): LeadForm => ({ formId: f.formId, status: f.status }));
    },
    async listLeads({ formId, since, deadline }): Promise<LeadPage> {
      gate();
      if (deadline && opts.clock.now().getTime() >= deadline.getTime()) throw new LeadAdsError('unavailable');
      if (Number.isNaN(since.getTime())) throw new LeadAdsError('invalid_request');
      form(formId);
      // newest first, as Meta returns them: a capped list misses the oldest
      const all = [...leads.values()]
        .filter((l) => l.formId === formId && l.createdAt.getTime() > since.getTime())
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      const cap = opts.maxLeadsPerList ?? Number.POSITIVE_INFINITY;
      return {
        leads: all
          .slice(0, cap)
          .map((l) => ({ leadId: l.leadId, formId: l.formId, adId: l.adId, createdAt: l.createdAt })),
        complete: all.length <= cap,
        skipped: 0,
      };
    },
    async formQuestions(formId) {
      gate();
      return form(formId).questions.map((q) => ({ ...q }));
    },
    async checkLeadAccess(pageId) {
      try {
        gate();
      } catch (e) {
        // only a permission refusal is "no access"; every other failure throws (as the Graph client)
        if (e instanceof LeadAdsError && e.code === 'permission_missing') return false;
        throw e;
      }
      if (!pages.has(pageId)) throw new LeadAdsError('not_found');
      return !revoked.has(pageId);
    },
    async subscribePage(pageId) {
      gate();
      page(pageId);
      subscribed.add(pageId);
    },
    async unsubscribePage(pageId) {
      gate();
      page(pageId); // unknown: not_found; no access: permission_missing (never "removed" while Meta may deliver)
      subscribed.delete(pageId);
    },
    async pageSubscribed(pageId) {
      gate();
      page(pageId);
      return subscribed.has(pageId);
    },
    async adNames(adIds, o) {
      gate();
      if (o?.deadline && opts.clock.now().getTime() >= o.deadline.getTime())
        throw new LeadAdsError('unavailable');
      if (adIds.length > 50) throw new LeadAdsError('invalid_request');
      const out = new Map<string, string>();
      for (const id of adIds) {
        const name = adNameOf.get(id);
        if (name !== undefined) out.set(id, name);
      }
      return out;
    },
  };

  const controls: SimulatorControls = {
    addPage: (pageId) => {
      pages.add(pageId);
    },
    addForm: ({ pageId, formId, status = 'active', questions = [] }) => {
      pages.add(pageId);
      forms.set(formId, { formId, pageId, status, questions: questions.map((q) => ({ ...q })) });
    },
    addLead: (lead) => {
      if (!forms.has(lead.formId)) throw new Error('simulator: add the form before its leads');
      leads.set(lead.leadId, copyLead(lead));
    },
    revokeAccess: (pageId) => {
      revoked.add(pageId);
    },
    failAll: (code) => {
      failing = code;
    },
    failNext: (code) => {
      failOnce = code;
    },
    isSubscribed: (pageId) => subscribed.has(pageId),
    setAdName: (adId, name) => {
      adNameOf.set(adId, name);
    },
    calls: () => callCount,
  };
  return { channel, controls };
}
