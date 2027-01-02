// The Platform pages' calls (M17-20 settings and maintenance, M17-21 e-mail; api/ops-openapi.yaml). Business ids go in the
// path; an e-mail address only ever in a request body, never in a URL.
import { ops } from '@ops/api/ops';
import type { SwitchState } from '@ops/lib/platform';

export interface Why {
  reason: string;
  ticket?: string;
}

export interface PlatformKeyState {
  name: string;
  set: boolean;
  changedAt: string | null;
  inDeployment: boolean;
}

export type UniteEnvironment = 'sandbox' | 'production';

/** The Unite API host in force for one environment and where it comes from (M15-S2). */
export interface UniteHost {
  value: string | null;
  source: 'console' | 'server' | 'built_in' | 'none';
  consoleValue: string | null;
  serverValue: string | null;
  builtInValue: string | null;
  changedAt: string | null;
}

/** The inbox search's message-text window and minimum length in force (M15-IX-5), read live by every search. */
export interface InboxSearchSettings {
  windowDays: number;
  minChars: number;
  defaultWindowDays: number;
  defaultMinChars: number;
  changedAt: string | null;
}

export type AiSwitchName = 'platform' | 'anthropic' | 'openai' | 'gemini' | 'openrouter';

/** The platform-wide AI switch and the switch of each AI provider (M15-IX group C, PADR-110): off until an owner turns them on. */
export interface AiSwitches {
  /** the automatic replies' AI calls one business may make in a minute, read live by the workers */
  autoReplyPerMinute: {
    value: number;
    defaultValue: number;
    min: number;
    max: number;
    changedAt: string | null;
  };
  platformEnabled: boolean;
  platformChangedAt: string | null;
  providers: { provider: Exclude<AiSwitchName, 'platform'>; enabled: boolean; changedAt: string | null }[];
}

export interface PlatformSettings {
  signupDailyLimit: { value: number | null; deploymentValue: number; changedAt: string | null };
  /** absent from an API older than M15-IX-5 */
  inboxSearch?: InboxSearchSettings;
  keys: PlatformKeyState[];
  secretStore: boolean;
  uniteHosts: Record<UniteEnvironment, UniteHost>;
}

export type JobMode = 'preview' | 'run';
export type BusinessLine = { businessId: string; failed?: boolean } & Record<string, unknown>;

export interface DeliveryCount {
  sent: number;
  failed: number;
  bounced: number;
}

export interface Delivery {
  at: string;
  kind: string;
  result: 'sent' | 'failed' | 'bounced';
  errorCode: string | null;
  businessId: string | null;
}

const biz = (id: string) => `/businesses/${encodeURIComponent(id)}`;

export const platform = {
  settings: () => ops.get<PlatformSettings>('/platform/settings'),
  setSignupLimit: (value: number, why: Why) =>
    ops.request<{ value: number; deploymentValue: number; changedAt: string }>(
      'PUT',
      '/platform/settings/signup-limit',
      {
        value,
        ...why,
      },
    ),
  setInboxSearch: (windowDays: number, minChars: number, why: Why) =>
    ops.request<InboxSearchSettings>('PUT', '/platform/settings/inbox-search', {
      windowDays,
      minChars,
      ...why,
    }),
  aiSwitches: () => ops.get<AiSwitches>('/platform/ai'),
  setAiAutoReplyLimit: (value: number, why: Why) =>
    ops.request<AiSwitches>('PUT', '/platform/ai/auto-reply-limit', { value, ...why }),
  /** applied at once by the API and within 30 seconds by the workers, so queued automatic replies stop within the minute */
  setAiSwitch: (name: AiSwitchName, on: boolean, why: Why) =>
    ops.request<AiSwitches>('PUT', `/platform/ai/switches/${encodeURIComponent(name)}`, { on, ...why }),
  /** an empty value clears the console value (the server setting, then the built-in host, is used again) */
  setUniteHost: (environment: UniteEnvironment, value: string, why: Why) =>
    ops.request<UniteHost>('PUT', `/platform/settings/unite-hosts/${encodeURIComponent(environment)}`, {
      value,
      ...why,
    }),
  /** the answer never holds the value: set / not set and the date only */
  setKey: (name: string, value: string, why: Why) =>
    ops.request<{ name: string; set: true; changedAt: string }>(
      'PUT',
      `/platform/keys/${encodeURIComponent(name)}`,
      {
        value,
        ...why,
      },
    ),
  switches: (businessId: string) =>
    ops.get<{ adResultsMeta: SwitchState; adResultsGoogle: SwitchState }>(`${biz(businessId)}/switches`),
  config: () => ops.get<{ settings: { name: string; value: string }[] }>('/platform/config'),

  secretOrphans: (body: Why & { mode: JobMode; businessId: string; deleteCount?: number }) =>
    ops.post<{
      outcome: 'listed' | 'deleted';
      removable: { purpose: string; createdAt: string }[];
      unknownPurpose: number;
      keptUnknownDay: number;
      deleted: number;
    }>('/platform/maintenance/secret-orphans', body),
  clearErasedMessages: (body: Why & { mode: JobMode }) =>
    ops.post<{ businesses: BusinessLine[] }>('/platform/maintenance/clear-erased-messages', body),
  backfillRoleTemplates: (body: Why & { mode: JobMode }) =>
    ops.post<{ businesses: BusinessLine[] }>('/platform/maintenance/backfill-role-templates', body),
  renewFeed: (body: Why & { mode: JobMode }, businessId?: string) =>
    ops.post<{ count: number; businesses: BusinessLine[] }>(
      businessId ? `${biz(businessId)}/maintenance/renew-feed` : '/platform/maintenance/renew-feed',
      body,
    ),
  adResultsStop: (
    body: Why & { mode: 'preview' | 'stop' | 'resume'; platform: 'meta' | 'google'; stopReason: string },
    businessId?: string,
  ) =>
    ops.post<{ businesses: { businessId: string; outcome: string; open?: number }[] }>(
      businessId ? `${biz(businessId)}/maintenance/ad-results-stop` : '/platform/maintenance/ad-results-stop',
      body,
    ),
  leadCheck: (businessId: string, why: Why) =>
    ops.post<{
      moved: boolean;
      openedAt: string | null;
      pagesWaiting: number;
      missing: { id: string; receivedAt: string }[];
      openBefore: string | null;
    }>(`${biz(businessId)}/maintenance/lead-check`, why),
  clearIpAllowlist: (businessId: string, body: Why & { mode: JobMode }) =>
    ops.post<{ entries: number; removed: number; state: string }>(
      `${biz(businessId)}/maintenance/clear-ip-allowlist`,
      body,
    ),
  partnerKeyCheck: (publicJwk: Record<string, unknown>, why: Why) =>
    ops.post<{ usable: boolean; algorithm: string | null; thumbprint: string | null }>(
      '/platform/maintenance/partner-key-check',
      { publicJwk, ...why },
    ),

  email: () =>
    ops.get<{
      sender: { from: string; server: string; tls: string } | null;
      mails: { kind: string; group: string }[];
    }>('/platform/email'),
  mailPreview: (kind: string) =>
    ops.get<{ kind: string; group: string; subject: string; text: string }>(
      `/platform/email/mails/${encodeURIComponent(kind)}`,
    ),
  testSend: (to: string, why: Why) => ops.post<{ sent: true }>('/platform/email/test-send', { to, ...why }),
  deliveries: (days: number) =>
    ops.get<{
      days: number;
      byKind: ({ kind: string } & DeliveryCount)[];
      byBusiness: ({ businessId: string } & DeliveryCount)[];
    }>(`/platform/email/deliveries?days=${days}`),
  /** the address goes in the body, never in the URL */
  lookup: (address: string, why: Why) =>
    ops.post<{ deliveries: Delivery[] }>('/platform/email/lookup', { address, ...why }),
};
