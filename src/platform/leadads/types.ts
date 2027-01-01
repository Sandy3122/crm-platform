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
  /**
   * M15-S111: the campaign, ad set and ad NAMES Meta returns with the lead (`campaign_name`, `adset_name`, `ad_name`); absent or
   * null when not returned. Names the business typed in Ads Manager, not the person's words.
   */
  readonly campaignName?: string | null;
  readonly adsetName?: string | null;
  readonly adName?: string | null;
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

/**
 * What a list of leads gives: a pointer, never the answers (M5 review: the hourly sweep must not pull 48 hours of
 * personal answers to build ids). The answers are read one lead at a time with `readLead` when the lead is processed.
 */
export interface LeadPointer {
  readonly leadId: string;
  readonly formId: string;
  readonly adId: string | null;
  readonly createdAt: Date;
}

/**
 * A list that stops at a page cap, or that the provider cannot page to its end, reports itself incomplete instead of
 * looking finished. Leads come newest first (as Meta returns them), so an incomplete list misses the OLDEST ones.
 * A list item the provider sends without a usable id, form or time cannot be stored and is counted in `skipped`.
 */
export interface LeadPage {
  readonly leads: readonly LeadPointer[];
  readonly complete: boolean;
  readonly skipped: number;
}

/** Usage reported by the provider on any answer (Meta: the app usage header, percent of the limit). */
export type UsageObserver = (usage: { percent: number }) => void;

export interface LeadAdsChannel {
  /**
   * Reads one lead with its answers, consents and attribution. Answers are bounded (200 answers, 50 values of 2,000
   * characters, 50 checkboxes): more is cut. `not_found` is ambiguous at Meta (also "no permission"): a caller retries
   * and then alerts, and never treats it as "the lead was deleted".
   */
  readLead(leadId: string): Promise<Lead>;
  /**
   * Every lead form of the Page (all pages followed); a list that cannot be read in full is `unavailable`.
   * `deadline`: no request starts after it, and none runs past it (`unavailable`), so a caller's time budget holds.
   */
  listForms(pageId: string, opts?: { deadline?: Date }): Promise<readonly LeadForm[]>;
  /** Pointers to the form's leads created strictly after `since`, newest first. `deadline` as for listForms. */
  listLeads(args: { formId: string; since: Date; deadline?: Date }): Promise<LeadPage>;
  /** The form's questions, for the mapping screen (PADR-037: new questions show as unmapped). */
  formQuestions(formId: string): Promise<readonly FormQuestion[]>;
  /**
   * true when the token can read this Page's LEADS (not only its forms: Leads Access Manager can allow one and not the
   * other). Only a permission refusal is `false`; any other failure throws. A Page with no form yet answers true.
   */
  checkLeadAccess(pageId: string): Promise<boolean>;
  /** Subscribes the Page to the app's `leadgen` webhook; repeating it is harmless. */
  subscribePage(pageId: string): Promise<void>;
  /**
   * Removes the Page's subscription; removing it twice is harmless. An unknown Page or a token without access THROWS:
   * the caller must not record "removed" while Meta may still deliver.
   */
  unsubscribePage(pageId: string): Promise<void>;
  /** true when the Page is subscribed to this app for `leadgen`. */
  pageSubscribed(pageId: string): Promise<boolean>;
  /**
   * The display names of these ads (M7-15: read at report time, never stored). At most 50 ids per call; an id the
   * token cannot see is simply absent from the answer. A failure of the provider (unavailable, rate limited, a dead
   * token, the deadline) throws; the caller shows ids without names. `deadline` as for listForms.
   * UNVERIFIED: whether a Page token may read ads (Meta's `ads_read`) has not been checked against live Meta; if it
   * may not, every id is absent and the report shows ids only.
   */
  adNames(adIds: readonly string[], opts?: { deadline?: Date }): Promise<ReadonlyMap<string, string>>;
}

/**
 * The channel of the connection behind one routed Page. It is given the work item's tenant and route: M5-04 reads
 * that route's ACTIVE connection with `withTenant(tenantId)`, takes the secret reference from that row only, checks the
 * row's Page id equals `pageExternalId`, and never keys anything (a cache included) by the Page id alone.
 */
export type LeadAdsResolver = (route: {
  tenantId: string;
  routeId: string;
  pageExternalId: string;
}) => Promise<LeadAdsChannel>;
