// The provider-neutral lead ads channel (PADR-045; M5-02). Every effect on Meta's lead ads goes through this interface:
// the Graph client (graph.ts) and the simulator (simulator.ts) implement it and pass one contract suite.
//
// The webhook only names a lead (docs/status/META-LEADADS-FACTS.md section 1); the answers are read here afterwards.
// Lead answers are personal data: a Lead lives in memory for the length of one processing run and is never logged,
// queued, put in an error or kept as a whole.

/** One answer of a lead form, keyed by the form field's key (never its label, PADR-037). */
export interface LeadAnswer {
  readonly key: string;
  readonly values: readonly string[];
}

/** One optional consent checkbox of the form (Meta's `custom_disclaimer_responses`). */
export interface LeadConsent {
  readonly key: string;
  readonly checked: boolean;
}

export interface Lead {
  readonly leadId: string;
  readonly formId: string;
  readonly createdAt: Date;
  /** First-touch attribution; null when the provider does not return it (organic leads have no ad). */
  readonly adId: string | null;
  readonly adsetId: string | null;
  readonly campaignId: string | null;
  /** true for a lead from an organic (not paid) form; null when not returned. */
  readonly isOrganic: boolean | null;
  readonly answers: readonly LeadAnswer[];
  readonly consents: readonly LeadConsent[];
}

export type FormStatus = 'active' | 'archived' | 'other';

export interface LeadForm {
  readonly formId: string;
  readonly status: FormStatus;
}

export interface FormQuestion {
  readonly key: string;
  /** shown to the tenant admin on the mapping screen; may change, so it never keys a mapping */
  readonly label: string;
  readonly type: string;
}

/** A list that stops at a page cap reports itself incomplete instead of looking finished. */
export interface LeadPage {
  readonly leads: readonly Lead[];
  readonly complete: boolean;
}

/** Usage reported by the provider on any answer (Meta: the app usage header, percent of the limit). */
export type UsageObserver = (usage: { percent: number }) => void;

export interface LeadAdsChannel {
  /** Reads one lead with its answers, consents and attribution. */
  readLead(leadId: string): Promise<Lead>;
  /** Every lead form of the Page (all pages followed, up to the cap). */
  listForms(pageId: string): Promise<readonly LeadForm[]>;
  /** The form's leads created strictly after `since`, oldest pages first as the provider returns them. */
  listLeads(args: { formId: string; since: Date }): Promise<LeadPage>;
  /** The form's questions, for the mapping screen (PADR-037: new questions show as unmapped). */
  formQuestions(formId: string): Promise<readonly FormQuestion[]>;
  /** true when the token can read this Page's lead forms. */
  checkLeadAccess(pageId: string): Promise<boolean>;
  /** Subscribes the Page to the app's `leadgen` webhook; repeating it is harmless. */
  subscribePage(pageId: string): Promise<void>;
  /** Removes the Page's subscription; removing one that is gone is harmless. */
  unsubscribePage(pageId: string): Promise<void>;
  /** true when the Page is subscribed to this app for `leadgen`. */
  pageSubscribed(pageId: string): Promise<boolean>;
}
