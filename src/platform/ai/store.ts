// What a business chose for AI, in the database (M15-IX group C, schema 116; PADR-110 points 1, 3, 5, 6, 8 and 11). Tables of the
// schema `ai`, read and written under the business's row level security, inside the caller's tenant transaction:
//  * ai.provider_key: the secret store's reference and the last 4 characters of the business's key per provider. The key itself
//    lives ONLY in the one secret store; it is read back by the gateway alone (`revealAiKey`), never returned, never logged;
//  * ai.job_config: the provider, model and switch of each job;
//  * ai.settings: the business's AI kill switch, the auto-reply switch and rules, the approved text and the disclosure.
// `dbAiConfigStore` is the gateway's `AiTenantConfigStore` over these tables: every `forTenant` reads ONE snapshot in its own
// short tenant transaction (so it must never be called inside one), so a change applies to the next call, with no restart.
// Audit rows carry ids and codes only (which provider, which job, which settings changed), never a key or a text.
import { audit } from '../audit/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { newSecretRef, SecretError, type SecretRef, type SecretStore } from '../secrets/index.ts';
import type { AiBusinessSwitches, AiJobConfig, AiTenantConfigStore } from './config-store.ts';
import { AI_KEY_PURPOSE, checkAiKeyValue, keyLast4, revealAiKey } from './keys.ts';
import { aiReady } from './ready.ts';
import {
  AI_JOBS,
  AI_PROVIDERS,
  AiGatewayError,
  type AiJob,
  type AiProvider,
  isAiJob,
  isAiProvider,
} from './types.ts';

/** The business's AI settings (one row; none = these defaults: AI off, auto-reply off, the disclosure on). */
export interface AiSettings {
  aiEnabled: boolean;
  disclosure: boolean;
  /** the business's own words before an AI reply; null = the platform's words in the Location's language */
  disclosureText: string | null;
  autoReplyEnabled: boolean;
  /** which chats: only those nobody has (`unassigned`), or every chat (`always`) */
  autoReplyWhen: 'unassigned' | 'always';
  /** when, in the Location's time zone */
  hoursMode: 'always' | 'within' | 'outside';
  /** minutes of the day: start 0..1439, end 1..1440 (an end before the start runs over midnight) */
  hoursStart: number;
  hoursEnd: number;
  /** ISO days, 1 = Monday .. 7 = Sunday */
  hoursDays: number[];
  replyCapPerHour: number;
  replyCapPerDay: number;
  replyMaxLength: number;
  instructions: string;
  knowledge: string;
  linkHosts: string[];
  allowedEmails: string[];
  urgentWords: string[];
  urgentIncludeDefaults: boolean;
  handoffWords: string[];
  handoffIncludeDefaults: boolean;
  forbiddenWords: string[];
  version: number;
  changedAt: Date | null;
}

export const DEFAULT_AI_SETTINGS: Readonly<AiSettings> = Object.freeze({
  aiEnabled: false,
  disclosure: true,
  disclosureText: null,
  autoReplyEnabled: false,
  autoReplyWhen: 'unassigned',
  hoursMode: 'always',
  hoursStart: 540,
  hoursEnd: 1080,
  hoursDays: [1, 2, 3, 4, 5, 6, 7],
  replyCapPerHour: 10,
  replyCapPerDay: 30,
  replyMaxLength: 1000,
  instructions: '',
  knowledge: '',
  linkHosts: [],
  allowedEmails: [],
  urgentWords: [],
  urgentIncludeDefaults: true,
  handoffWords: [],
  handoffIncludeDefaults: true,
  forbiddenWords: [],
  version: 0,
  changedAt: null,
}) as Readonly<AiSettings>;

/** The limits of each setting (the table's checks say the same). */
export const AI_SETTING_LIMITS = {
  disclosureText: 100,
  instructions: 8_000,
  knowledge: 20_000,
  linkHosts: 20,
  allowedEmails: 20,
  words: 50,
  word: 60,
  replyCapPerHour: { min: 1, max: 10 },
  replyCapPerDay: { min: 1, max: 100 },
  replyMaxLength: { min: 1, max: 4_096 },
} as const;

/** A settings value refused, with the field and a code (the route answers 400 with both). */
export class AiSettingsRefused extends Error {
  readonly field: string;
  readonly code: string;
  constructor(field: string, code: string) {
    super(`ai settings: ${field} ${code}`);
    this.field = field;
    this.code = code;
  }
}

type SettingsRow = {
  ai_enabled: boolean;
  disclosure: boolean;
  disclosure_text: string | null;
  auto_reply_enabled: boolean;
  auto_reply_when: 'unassigned' | 'always';
  hours_mode: 'always' | 'within' | 'outside';
  hours_start: number;
  hours_end: number;
  hours_days: number[];
  reply_cap_per_hour: number;
  reply_cap_per_day: number;
  reply_max_length: number;
  instructions: string;
  knowledge: string;
  link_hosts: string[];
  allowed_emails: string[];
  urgent_words: string[];
  urgent_include_defaults: boolean;
  handoff_words: string[];
  handoff_include_defaults: boolean;
  forbidden_words: string[];
  version: number;
  changed_at: Date;
};

const fromRow = (r: SettingsRow): AiSettings => ({
  aiEnabled: r.ai_enabled,
  disclosure: r.disclosure,
  disclosureText: r.disclosure_text,
  autoReplyEnabled: r.auto_reply_enabled,
  autoReplyWhen: r.auto_reply_when,
  hoursMode: r.hours_mode,
  hoursStart: r.hours_start,
  hoursEnd: r.hours_end,
  hoursDays: [...r.hours_days].map(Number),
  replyCapPerHour: r.reply_cap_per_hour,
  replyCapPerDay: r.reply_cap_per_day,
  replyMaxLength: r.reply_max_length,
  instructions: r.instructions,
  knowledge: r.knowledge,
  linkHosts: [...r.link_hosts],
  allowedEmails: [...r.allowed_emails],
  urgentWords: [...r.urgent_words],
  urgentIncludeDefaults: r.urgent_include_defaults,
  handoffWords: [...r.handoff_words],
  handoffIncludeDefaults: r.handoff_include_defaults,
  forbiddenWords: [...r.forbidden_words],
  version: r.version,
  changedAt: new Date(r.changed_at),
});

/** The business's settings (the defaults when it never saved any). The caller asked aiReady. */
export async function readAiSettings(tx: TenantTx): Promise<AiSettings> {
  const r = await tx.db.selectFrom('ai.settings').selectAll().executeTakeFirst();
  return r
    ? fromRow(r as unknown as SettingsRow)
    : { ...DEFAULT_AI_SETTINGS, hoursDays: [1, 2, 3, 4, 5, 6, 7] };
}

/** The switches the queueing of an automatic reply reads (the caller asked aiReady): AI on, auto-reply on, and which chats. */
export async function readAutoReplySwitch(
  tx: TenantTx,
): Promise<{ on: boolean; when: 'unassigned' | 'always' }> {
  const s = await tx.db
    .selectFrom('ai.settings')
    .select(['ai_enabled', 'auto_reply_enabled', 'auto_reply_when'])
    .executeTakeFirst();
  return {
    on: s?.ai_enabled === true && s.auto_reply_enabled === true,
    when: s?.auto_reply_when ?? 'unassigned',
  };
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse control and direction characters
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: a word is one line
const LINE_CONTROL = /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,63}$/;

function text(field: string, v: unknown, max: number, allowEmpty: boolean): string {
  if (typeof v !== 'string') throw new AiSettingsRefused(field, 'invalid');
  if (v.length > max) throw new AiSettingsRefused(field, 'too_long');
  if (!allowEmpty && v.trim().length === 0) throw new AiSettingsRefused(field, 'required');
  if (CONTROL.test(v)) throw new AiSettingsRefused(field, 'invalid');
  return v;
}

function list(field: string, v: unknown, max: number, check: (s: string) => string | null): string[] {
  if (!Array.isArray(v)) throw new AiSettingsRefused(field, 'invalid');
  if (v.length > max) throw new AiSettingsRefused(field, 'too_many');
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string') throw new AiSettingsRefused(field, 'invalid');
    const c = check(x.trim());
    if (c === null) throw new AiSettingsRefused(field, 'invalid');
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

const word = (s: string): string | null =>
  s.length >= 1 && s.length <= AI_SETTING_LIMITS.word && !LINE_CONTROL.test(s) ? s : null;

const int = (field: string, v: unknown, min: number, max: number): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
    throw new AiSettingsRefused(field, 'out_of_range');
  return v;
};
const bool = (field: string, v: unknown): boolean => {
  if (typeof v !== 'boolean') throw new AiSettingsRefused(field, 'invalid');
  return v;
};

export type AiSettingsPatch = Partial<Omit<AiSettings, 'version' | 'changedAt'>>;

/** Checks a patch and answers the settings it would make (every value in its limits). Throws AiSettingsRefused. */
export function applyAiSettingsPatch(cur: AiSettings, p: AiSettingsPatch): AiSettings {
  const n: AiSettings = { ...cur, hoursDays: [...cur.hoursDays] };
  if (p.aiEnabled !== undefined) n.aiEnabled = bool('ai_enabled', p.aiEnabled);
  if (p.disclosure !== undefined) n.disclosure = bool('disclosure', p.disclosure);
  if (p.disclosureText !== undefined)
    n.disclosureText =
      p.disclosureText === null
        ? null
        : text('disclosure_text', p.disclosureText, AI_SETTING_LIMITS.disclosureText, false).trim();
  if (p.disclosureText !== undefined && n.disclosureText !== null && LINE_CONTROL.test(n.disclosureText))
    throw new AiSettingsRefused('disclosure_text', 'invalid');
  if (p.autoReplyEnabled !== undefined) n.autoReplyEnabled = bool('auto_reply_enabled', p.autoReplyEnabled);
  if (p.autoReplyWhen !== undefined) {
    if (p.autoReplyWhen !== 'unassigned' && p.autoReplyWhen !== 'always')
      throw new AiSettingsRefused('auto_reply_when', 'invalid');
    n.autoReplyWhen = p.autoReplyWhen;
  }
  if (p.hoursMode !== undefined) {
    if (!['always', 'within', 'outside'].includes(p.hoursMode))
      throw new AiSettingsRefused('hours_mode', 'invalid');
    n.hoursMode = p.hoursMode;
  }
  if (p.hoursStart !== undefined) n.hoursStart = int('hours_start', p.hoursStart, 0, 1439);
  if (p.hoursEnd !== undefined) n.hoursEnd = int('hours_end', p.hoursEnd, 1, 1440);
  if (p.hoursDays !== undefined) {
    if (!Array.isArray(p.hoursDays) || p.hoursDays.length === 0 || p.hoursDays.length > 7)
      throw new AiSettingsRefused('hours_days', 'invalid');
    const days = [...new Set(p.hoursDays.map((d) => int('hours_days', d, 1, 7)))].sort((a, b) => a - b);
    n.hoursDays = days;
  }
  const L = AI_SETTING_LIMITS;
  if (p.replyCapPerHour !== undefined)
    n.replyCapPerHour = int(
      'reply_cap_per_hour',
      p.replyCapPerHour,
      L.replyCapPerHour.min,
      L.replyCapPerHour.max,
    );
  if (p.replyCapPerDay !== undefined)
    n.replyCapPerDay = int('reply_cap_per_day', p.replyCapPerDay, L.replyCapPerDay.min, L.replyCapPerDay.max);
  if (p.replyMaxLength !== undefined)
    n.replyMaxLength = int('reply_max_length', p.replyMaxLength, L.replyMaxLength.min, L.replyMaxLength.max);
  if (p.instructions !== undefined)
    n.instructions = text('instructions', p.instructions, L.instructions, true);
  if (p.knowledge !== undefined) n.knowledge = text('knowledge', p.knowledge, L.knowledge, true);
  if (p.linkHosts !== undefined)
    n.linkHosts = list('link_hosts', p.linkHosts, L.linkHosts, (s) => {
      const h = s.toLowerCase().replace(/\.$/, '');
      return HOST.test(h) ? h : null;
    });
  if (p.allowedEmails !== undefined)
    n.allowedEmails = list('allowed_emails', p.allowedEmails, L.allowedEmails, (s) =>
      EMAIL.test(s) ? s.toLowerCase() : null,
    );
  if (p.urgentWords !== undefined) n.urgentWords = list('urgent_words', p.urgentWords, L.words, word);
  if (p.urgentIncludeDefaults !== undefined)
    n.urgentIncludeDefaults = bool('urgent_include_defaults', p.urgentIncludeDefaults);
  if (p.handoffWords !== undefined) n.handoffWords = list('handoff_words', p.handoffWords, L.words, word);
  if (p.handoffIncludeDefaults !== undefined)
    n.handoffIncludeDefaults = bool('handoff_include_defaults', p.handoffIncludeDefaults);
  if (p.forbiddenWords !== undefined)
    n.forbiddenWords = list('forbidden_words', p.forbiddenWords, L.words, word);
  if (n.hoursStart === n.hoursEnd) throw new AiSettingsRefused('hours_end', 'same_as_start');
  return n;
}

/** The warnings a business sees with its settings (warn, don't block; owner's rule of 2026-12-23). */
export function aiSettingsWarnings(s: AiSettings): string[] {
  const w: string[] = [];
  if (!s.disclosure) w.push('disclosure_off');
  if (s.autoReplyEnabled && !s.aiEnabled) w.push('ai_off');
  if (s.autoReplyEnabled && s.knowledge.trim() === '' && s.instructions.trim() === '')
    w.push('no_instructions');
  if (!s.urgentIncludeDefaults) w.push('urgent_defaults_off');
  if (!s.handoffIncludeDefaults) w.push('handoff_defaults_off');
  return w;
}

/**
 * Saves a patch of the settings (the row is made on the first save) and writes one audit row with the names of the settings
 * that changed (codes), never a value. Throws AiSettingsRefused for a value outside its limits.
 */
export async function saveAiSettings(
  tx: TenantTx,
  patch: AiSettingsPatch,
  a: { membershipId: string; at: Date; correlationId: string },
): Promise<AiSettings> {
  if (!isUuid(a.membershipId)) throw new Error('ai settings: the actor is not a Membership');
  const locked = await tx.db.selectFrom('ai.settings').selectAll().forUpdate().executeTakeFirst();
  const cur = locked ? fromRow(locked as unknown as SettingsRow) : readDefaults();
  const n = applyAiSettingsPatch(cur, patch);
  const changed = (Object.keys(patch) as (keyof AiSettingsPatch)[]).filter(
    (k) => JSON.stringify(cur[k]) !== JSON.stringify(n[k]),
  );
  const values = {
    ai_enabled: n.aiEnabled,
    disclosure: n.disclosure,
    disclosure_text: n.disclosureText,
    auto_reply_enabled: n.autoReplyEnabled,
    auto_reply_when: n.autoReplyWhen,
    hours_mode: n.hoursMode,
    hours_start: n.hoursStart,
    hours_end: n.hoursEnd,
    hours_days: n.hoursDays,
    reply_cap_per_hour: n.replyCapPerHour,
    reply_cap_per_day: n.replyCapPerDay,
    reply_max_length: n.replyMaxLength,
    instructions: n.instructions,
    knowledge: n.knowledge,
    link_hosts: n.linkHosts,
    allowed_emails: n.allowedEmails,
    urgent_words: n.urgentWords,
    urgent_include_defaults: n.urgentIncludeDefaults,
    handoff_words: n.handoffWords,
    handoff_include_defaults: n.handoffIncludeDefaults,
    forbidden_words: n.forbiddenWords,
    changed_at: a.at,
    changed_by: a.membershipId,
  };
  if (locked) {
    if (changed.length === 0) return cur;
    await tx.db
      .updateTable('ai.settings')
      .set({ ...values, version: cur.version + 1 })
      .execute();
  } else {
    await tx.db
      .insertInto('ai.settings')
      .values({ ...values, version: 1 })
      .execute();
  }
  await audit(tx, {
    actorType: 'membership',
    actorId: a.membershipId,
    action: 'ai.settings_changed',
    correlationId: a.correlationId,
    data: { changed: changed.map(snake) },
  });
  return readAiSettings(tx);
}

const readDefaults = (): AiSettings => ({ ...DEFAULT_AI_SETTINGS, hoursDays: [1, 2, 3, 4, 5, 6, 7] });
const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

// ---------------------------------------------------------------------------------------------------------------------------
// keys

export interface AiKeyState {
  provider: AiProvider;
  last4: string;
  status: 'ok' | 'invalid' | 'unchecked';
  /** the gateway's code of the last check when it was not ok (`key_refused`, `timeout`, `provider_off`, ...) */
  checkCode: string | null;
  checkedAt: Date | null;
  savedAt: Date;
  disclosureAcceptedAt: Date;
}

/** The business's saved keys: provider, last 4 characters and the check; never the key or its reference. */
export async function listAiKeys(tx: TenantTx): Promise<AiKeyState[]> {
  const rows = await tx.db
    .selectFrom('ai.provider_key')
    .select([
      'provider',
      'key_last4',
      'status',
      'check_code',
      'checked_at',
      'changed_at',
      'disclosure_accepted_at',
    ])
    .orderBy('provider')
    .execute();
  return rows.map((r) => ({
    provider: r.provider,
    last4: r.key_last4,
    status: r.status,
    checkCode: r.check_code,
    checkedAt: r.checked_at ? new Date(r.checked_at) : null,
    savedAt: new Date(r.changed_at),
    disclosureAcceptedAt: new Date(r.disclosure_accepted_at),
  }));
}

/** The check of a key as stored: `ok`, `invalid` (the vendor refused the key) or `unchecked` (it could not be asked). */
export function keyCheckOf(check: { ok: true } | { ok: false; code: string }): {
  status: 'ok' | 'invalid' | 'unchecked';
  code: string | null;
} {
  if (check.ok) return { status: 'ok', code: null };
  return { status: check.code === 'key_refused' ? 'invalid' : 'unchecked', code: check.code };
}

/** Runs one tenant transaction of the caller's business (a route's pipeline, or `db.withTenant`). */
export type TenantRun = <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;

/**
 * Saves or replaces a business's key for one provider (PADR-110 points 1, 4 and 5), in the order of `savePlatformKey`:
 *  * a new key: the row (reference, last 4, the disclosure accepted, the check) is committed first, then the value goes into the
 *    secret store; a store that fails takes the row away again (no row without its secret);
 *  * a replaced key: the store's value is replaced first (same reference), then the row (last 4, who, when, the check).
 * Audited `ai.key_saved` / `ai.key_replaced` with the provider and the check's code. The value is never returned or logged.
 */
export async function saveAiKey(
  run: TenantRun,
  secrets: SecretStore,
  a: {
    tenantId: string;
    provider: AiProvider;
    value: string;
    membershipId: string;
    at: Date;
    correlationId: string;
    check: { status: 'ok' | 'invalid' | 'unchecked'; code: string | null };
  },
): Promise<AiKeyState> {
  if (!isAiProvider(a.provider) || !checkAiKeyValue(a.value) || !isUuid(a.membershipId))
    throw new AiGatewayError('invalid_input');
  const last4 = keyLast4(a.value);
  const known = await run((tx) =>
    tx.db
      .selectFrom('ai.provider_key')
      .select('secret_ref')
      .where('provider', '=', a.provider)
      .executeTakeFirst(),
  );
  const row = {
    key_last4: last4,
    disclosure_accepted_by: a.membershipId,
    disclosure_accepted_at: a.at,
    status: a.check.status,
    check_code: a.check.code,
    checked_at: a.check.status === 'unchecked' && a.check.code === null ? null : a.at,
    changed_at: a.at,
    changed_by: a.membershipId,
  };
  const auditRow = (tx: TenantTx, action: 'ai.key_saved' | 'ai.key_replaced') =>
    audit(tx, {
      actorType: 'membership',
      actorId: a.membershipId,
      action,
      correlationId: a.correlationId,
      data: {
        provider: a.provider,
        status: a.check.status,
        ...(a.check.code ? { check_code: a.check.code } : {}),
      },
    });
  if (known) {
    await secrets.rotate(known.secret_ref as SecretRef, a.value, a.tenantId);
    await run(async (tx) => {
      await tx.db.updateTable('ai.provider_key').set(row).where('provider', '=', a.provider).execute();
      await auditRow(tx, 'ai.key_replaced');
    });
  } else {
    const ref = newSecretRef(AI_KEY_PURPOSE);
    // a second admin saving the first key of this provider at once fails here (unique), before anything reaches the store
    await run(async (tx) => {
      await tx.db
        .insertInto('ai.provider_key')
        .values({ provider: a.provider, secret_ref: ref, created_at: a.at, ...row })
        .execute();
      await auditRow(tx, 'ai.key_saved');
    });
    try {
      await secrets.putAt(a.tenantId, ref, a.value);
    } catch (e) {
      await run((tx) =>
        tx.db
          .deleteFrom('ai.provider_key')
          .where('provider', '=', a.provider)
          .where('secret_ref', '=', ref)
          .execute(),
      );
      throw e;
    }
  }
  return {
    provider: a.provider,
    last4,
    status: a.check.status,
    checkCode: a.check.code,
    checkedAt: row.checked_at,
    savedAt: a.at,
    disclosureAcceptedAt: a.at,
  };
}

/**
 * Deletes a business's key row, in the caller's transaction, audited `ai.key_removed` (the provider only). Answers the secret
 * store's reference for `forgetAiKeySecret` AFTER the commit, or null when no key was saved for the provider.
 */
export async function deleteAiKeyRow(
  tx: TenantTx,
  a: { provider: AiProvider; membershipId: string | null; correlationId: string },
): Promise<SecretRef | null> {
  const r = await tx.db
    .deleteFrom('ai.provider_key')
    .where('provider', '=', a.provider)
    .returning('secret_ref')
    .executeTakeFirst();
  if (!r) return null;
  await audit(tx, {
    actorType: a.membershipId ? 'membership' : 'system',
    actorId: a.membershipId,
    action: 'ai.key_removed',
    correlationId: a.correlationId,
    data: { provider: a.provider },
  });
  return r.secret_ref as SecretRef;
}

/** Removes a key's value from the secret store, after its row went; one already gone is fine. */
export async function forgetAiKeySecret(
  secrets: SecretStore,
  ref: SecretRef,
  tenantId: string,
): Promise<void> {
  try {
    await secrets.remove(ref, tenantId);
  } catch (e) {
    if (!(e instanceof SecretError && e.code === 'not_found')) throw e;
  }
}

/**
 * Removes a business's key: the row first, then its value in the secret store. A store that fails after the row went leaves a
 * secret no row names: the orphan report lists it. Answers false when no key was saved for the provider.
 */
export async function removeAiKey(
  run: TenantRun,
  secrets: SecretStore,
  a: { tenantId: string; provider: AiProvider; membershipId: string | null; correlationId: string },
): Promise<boolean> {
  const ref = await run((tx) => deleteAiKeyRow(tx, a));
  if (ref === null) return false;
  await forgetAiKeySecret(secrets, ref, a.tenantId);
  return true;
}

/**
 * The offboarding's step (PADR-031, M15-IX group C): every key of the business, the secret first, then its row (a secret of
 * another deployment or business throws its code and the row stays, so the step fails and is run again). Answers the count.
 * Nothing below schema 116.
 */
export async function removeEveryAiKey(
  run: TenantRun,
  secrets: SecretStore | undefined,
  tenantId: string,
): Promise<number> {
  const keys = await run(async (tx) =>
    (await aiReady(tx))
      ? tx.db.selectFrom('ai.provider_key').select(['id', 'secret_ref']).orderBy('id').execute()
      : [],
  );
  if (keys.length === 0) return 0;
  if (!secrets) throw new AiGatewayError('config_unavailable');
  for (const k of keys) {
    await forgetAiKeySecret(secrets, k.secret_ref as SecretRef, tenantId);
    await run((tx) => tx.db.deleteFrom('ai.provider_key').where('id', '=', k.id).execute());
  }
  return keys.length;
}

// ---------------------------------------------------------------------------------------------------------------------------
// jobs

export interface AiJobState extends AiJobConfig {
  job: AiJob;
  modelListed: boolean | null;
  changedAt: Date;
}

export async function listAiJobs(tx: TenantTx): Promise<AiJobState[]> {
  const rows = await tx.db.selectFrom('ai.job_config').selectAll().execute();
  return AI_JOBS.flatMap((job) => {
    const r = rows.find((x) => x.job === job);
    return r
      ? [
          {
            job,
            provider: r.provider,
            model: r.model,
            enabled: r.enabled,
            modelListed: r.model_listed,
            changedAt: new Date(r.changed_at),
          },
        ]
      : [];
  });
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
export const isModelId = (v: unknown): v is string => typeof v === 'string' && MODEL.test(v);

/** Saves a job's provider, model and switch; audited `ai.job_changed` with the job, the provider and the switch (codes). */
export async function saveAiJob(
  tx: TenantTx,
  job: AiJob,
  c: AiJobConfig & { modelListed: boolean | null },
  a: { membershipId: string; at: Date; correlationId: string },
): Promise<AiJobState> {
  if (!isAiJob(job) || !isAiProvider(c.provider) || !isModelId(c.model) || typeof c.enabled !== 'boolean')
    throw new AiGatewayError('invalid_input');
  const values = {
    provider: c.provider,
    model: c.model,
    enabled: c.enabled,
    model_listed: c.modelListed,
    changed_at: a.at,
    changed_by: a.membershipId,
  };
  await tx.db
    .insertInto('ai.job_config')
    .values({ job, ...values })
    .onConflict((oc) => oc.columns(['tenant_id', 'job']).doUpdateSet(values))
    .execute();
  await audit(tx, {
    actorType: 'membership',
    actorId: a.membershipId,
    action: 'ai.job_changed',
    correlationId: a.correlationId,
    data: { job, provider: c.provider, enabled: c.enabled },
  });
  return { job, ...c, changedAt: a.at };
}

// ---------------------------------------------------------------------------------------------------------------------------
// the gateway's store

interface Snapshot {
  switches: AiBusinessSwitches;
  jobs: Map<AiJob, AiJobConfig>;
  keys: Map<AiProvider, SecretRef>;
}

/**
 * The gateway's settings reader over the tables above (the same contract as InMemoryAiConfigStore). Each `forTenant` reads ONE
 * snapshot, in its own short transaction of that business, the first time it is asked; the key is then read from the secret
 * store through `revealAiKey`. Below schema 116 the business has AI off. Never call it inside a tenant transaction (the gateway
 * is called outside one: a vendor call never holds a database connection).
 */
export function dbAiConfigStore(o: {
  db: Pick<Database, 'withTenant'>;
  secrets: SecretStore | undefined;
}): AiTenantConfigStore {
  return {
    forTenant(tenantId) {
      if (!isUuid(tenantId)) throw new AiGatewayError('invalid_input');
      let snap: Promise<Snapshot> | undefined;
      const load = (): Promise<Snapshot> => {
        snap ??= o.db.withTenant(tenantId, async (tx) => {
          if (!(await aiReady(tx)))
            return { switches: { aiEnabled: false, disclosure: true }, jobs: new Map(), keys: new Map() };
          const s = await tx.db
            .selectFrom('ai.settings')
            .select(['ai_enabled', 'disclosure'])
            .executeTakeFirst();
          const jobs = await tx.db
            .selectFrom('ai.job_config')
            .select(['job', 'provider', 'model', 'enabled'])
            .execute();
          const keys = await tx.db.selectFrom('ai.provider_key').select(['provider', 'secret_ref']).execute();
          return {
            switches: { aiEnabled: s?.ai_enabled === true, disclosure: s ? s.disclosure : true },
            jobs: new Map(
              jobs.map((j) => [j.job, { provider: j.provider, model: j.model, enabled: j.enabled }]),
            ),
            keys: new Map(keys.map((k) => [k.provider, k.secret_ref as SecretRef])),
          };
        });
        // a failed read is not kept: the next call reads again
        snap.catch(() => {
          snap = undefined;
        });
        return snap;
      };
      return {
        getSwitches: async () => ({ ...(await load()).switches }),
        getJobConfig: async (job) => {
          const c = (await load()).jobs.get(job);
          return c ? { ...c } : null;
        },
        getKey: async (provider) => {
          const ref = (await load()).keys.get(provider);
          if (!ref) return null;
          if (!o.secrets) throw new AiGatewayError('config_unavailable');
          return revealAiKey(o.secrets, ref, tenantId);
        },
      };
    },
  };
}

/** Every provider and whether the business saved a key for it (for the settings answer). */
export const AI_PROVIDER_LIST: readonly AiProvider[] = AI_PROVIDERS;
