// M16-11b (plan 4.2): a business's setting per ad platform, and its switch per Location. Commands only; the routes and the screen
// come with M16-12b. The mode is off until the business chooses: a business that does not use this gets no rows and no noise.
// Going live stores the moment; nothing that happened before it is sent. Test mode stores its own moment. A restore or a move
// switches every platform off and clears both moments (export-sources.ts).
import { audit } from '../../platform/audit/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { locationExists } from './location.ts';
import { reopenNoClickIdRows } from './reopen.ts';
import { AD_MODES, type AdMode, type AdPlatform, type AdResultCtx, isAdPlatform } from './types.ts';

export interface AdResultSetting {
  platform: AdPlatform;
  mode: AdMode;
  /** set exactly while live: the moment it went live */
  liveSince: Date | null;
  /** set only while in test: the moment test was switched on */
  testSince: Date | null;
  /** a stage an automation set counts (off: only a person's move counts) */
  automationStages: boolean;
  sendPhoneHash: boolean;
  sendEmailHash: boolean;
  /** M16 C0: website leads are sent to Meta (M16-13c); off at first */
  sendWebsiteLeads: boolean;
  slowUntil: Date | null;
  nextSendAt: Date | null;
  lastAcceptedAt: Date | null;
  /** 0: no row yet (everything off) */
  version: number;
}

export interface AdResultLocationSwitch {
  platform: AdPlatform;
  locationId: string;
  enabled: boolean;
  changedAt: Date;
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};
const date = (v: Date | string | null): Date | null => (v === null ? null : new Date(v));

const OFF = (platform: AdPlatform): AdResultSetting => ({
  platform,
  mode: 'off',
  liveSince: null,
  testSince: null,
  automationStages: false,
  sendPhoneHash: false,
  sendEmailHash: false,
  sendWebsiteLeads: false,
  slowUntil: null,
  nextSendAt: null,
  lastAcceptedAt: null,
  version: 0,
});

type SettingRow = {
  platform: AdPlatform;
  mode: AdMode;
  live_since: Date | string | null;
  test_since: Date | string | null;
  automation_stages: boolean;
  send_phone_hash: boolean;
  send_email_hash: boolean;
  send_website_leads: boolean;
  slow_until: Date | string | null;
  next_send_at: Date | string | null;
  last_accepted_at: Date | string | null;
  version: number;
};
const toSetting = (r: SettingRow): AdResultSetting => ({
  platform: r.platform,
  mode: r.mode,
  liveSince: date(r.live_since),
  testSince: date(r.test_since),
  automationStages: r.automation_stages,
  sendPhoneHash: r.send_phone_hash,
  sendEmailHash: r.send_email_hash,
  sendWebsiteLeads: r.send_website_leads,
  slowUntil: date(r.slow_until),
  nextSendAt: date(r.next_send_at),
  lastAcceptedAt: date(r.last_accepted_at),
  version: r.version,
});
const COLUMNS = [
  'platform',
  'mode',
  'live_since',
  'test_since',
  'automation_stages',
  'send_phone_hash',
  'send_email_hash',
  'send_website_leads',
  'slow_until',
  'next_send_at',
  'last_accepted_at',
  'version',
] as const;

/** The business's setting of a platform (everything off when it never chose anything). */
export async function getAdResultSetting(tx: TenantTx, platform: AdPlatform): Promise<AdResultSetting> {
  if (!isAdPlatform(platform)) bad('platform', 'invalid');
  const r = await tx.db
    .selectFrom('adresult.setting')
    .select(COLUMNS)
    .where('platform', '=', platform)
    .executeTakeFirst();
  return r ? toSetting(r as SettingRow) : OFF(platform);
}

/** The settings of both platforms, Meta first. */
export async function listAdResultSettings(tx: TenantTx): Promise<AdResultSetting[]> {
  return [await getAdResultSetting(tx, 'meta'), await getAdResultSetting(tx, 'google')];
}

/**
 * M16-12a: the row of the platform, made when missing, locked FOR NO KEY UPDATE until commit. The one lock order of ad results:
 * this row first, then the platform's connection rows, then its result rows (the sender's turn, a swap, a removal, a health write).
 */
export async function lockAdResultSettingRow(
  tx: TenantTx,
  now: Date,
  platform: AdPlatform,
): Promise<AdResultSetting> {
  await tx.db
    .insertInto('adresult.setting')
    .values({ platform, created_at: now, updated_at: now })
    .onConflict((oc) => oc.columns(['tenant_id', 'platform']).doNothing())
    .execute();
  const r = await tx.db
    .selectFrom('adresult.setting')
    .select(COLUMNS)
    .where('platform', '=', platform)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  return toSetting(r as SettingRow);
}

/** The row of the platform, made when missing, locked until commit (one writer of a setting at a time). */
async function lockSetting(c: AdResultCtx, platform: AdPlatform): Promise<AdResultSetting> {
  const now = c.clock.now();
  const made = await c.tx.db
    .insertInto('adresult.setting')
    .values({ platform, created_at: now, updated_at: now })
    .onConflict((oc) => oc.columns(['tenant_id', 'platform']).doNothing())
    .returning('platform')
    .executeTakeFirst();
  const r = await c.tx.db
    .selectFrom('adresult.setting')
    .select(COLUMNS)
    .where('platform', '=', platform)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const cur = toSetting(r as SettingRow);
  if (made) madeNow.add(cur);
  return cur;
}

/** Settings whose row this transaction just made: the person read them as version 0 (everything off, no row). */
const madeNow = new WeakSet<AdResultSetting>();

const checkVersion = (cur: AdResultSetting, expected: number | undefined) => {
  const read = madeNow.has(cur) ? 0 : cur.version;
  if (expected !== undefined && expected !== read) throw new ProblemError('precondition_failed');
};

/**
 * Results the platform took and was still checking, when it is switched off: nobody asks any more, and they may have been
 * counted, so they end `unknown` / `switched_off`, as at Disconnect.
 */
export async function endCheckingResults(tx: TenantTx, now: Date, platform: AdPlatform): Promise<void> {
  await sql`
    update adresult.ad_result
       set state = 'unknown', reason = 'switched_off', finished_at = ${now}, lease_until = null, next_attempt_at = null
     where platform = ${platform} and state = 'checking'`.execute(tx.db);
}

/**
 * Off, test or live. Live stores the moment it went live (only new events from now on); test stores its own moment; off clears
 * both. The same mode again changes nothing (the moment stays).
 */
export async function setAdResultMode(
  c: AdResultCtx,
  platform: AdPlatform,
  mode: AdMode,
  o: { expectedVersion?: number } = {},
): Promise<AdResultSetting> {
  if (!isAdPlatform(platform)) bad('platform', 'invalid');
  if (!AD_MODES.includes(mode)) bad('mode', 'invalid');
  const cur = await lockSetting(c, platform);
  checkVersion(cur, o.expectedVersion);
  if (cur.mode === mode && cur.version > 0) return cur;
  const now = c.clock.now();
  const r = await c.tx.db
    .updateTable('adresult.setting')
    .set((eb) => ({
      mode,
      live_since: mode === 'live' ? now : null,
      test_since: mode === 'test' ? now : null,
      version: eb('version', '+', 1),
      updated_at: now,
    }))
    .where('platform', '=', platform)
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
  await audit(c.tx, {
    ...c.actor,
    action: 'ad_result.mode_changed',
    entityType: 'ad_result_setting',
    data: { platform, mode, version: r.version },
  });
  if (mode === 'off') await endCheckingResults(c.tx, now, platform);
  // M16-12b: rows may be waiting already (switched off and on again, a test after live): the sender looks now, not in the hourly check
  if (mode !== 'off') await c.wake?.(c.tx, platform, now);
  return toSetting(r as SettingRow);
}

export interface AdResultSwitches {
  automationStages?: boolean;
  sendPhoneHash?: boolean;
  sendEmailHash?: boolean;
  /** M16 C0 (used by M16-13c): website leads go to Meta */
  sendWebsiteLeads?: boolean;
}

/** The switches of a platform: stages set by an automation, the hashed phone, the hashed e-mail (all off at first). */
export async function setAdResultSwitches(
  c: AdResultCtx,
  platform: AdPlatform,
  patch: AdResultSwitches,
  o: { expectedVersion?: number } = {},
): Promise<AdResultSetting> {
  if (!isAdPlatform(platform)) bad('platform', 'invalid');
  for (const [k, v] of Object.entries(patch))
    if (v !== undefined && typeof v !== 'boolean') bad(k, 'invalid');
  const cur = await lockSetting(c, platform);
  checkVersion(cur, o.expectedVersion);
  const next = {
    automation_stages: patch.automationStages ?? cur.automationStages,
    send_phone_hash: patch.sendPhoneHash ?? cur.sendPhoneHash,
    send_email_hash: patch.sendEmailHash ?? cur.sendEmailHash,
    send_website_leads: patch.sendWebsiteLeads ?? cur.sendWebsiteLeads,
  };
  if (
    cur.version > 0 &&
    next.automation_stages === cur.automationStages &&
    next.send_phone_hash === cur.sendPhoneHash &&
    next.send_email_hash === cur.sendEmailHash &&
    next.send_website_leads === cur.sendWebsiteLeads
  )
    return cur;
  const r = await c.tx.db
    .updateTable('adresult.setting')
    .set((eb) => ({ ...next, version: eb('version', '+', 1), updated_at: c.clock.now() }))
    .where('platform', '=', platform)
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
  await audit(c.tx, {
    ...c.actor,
    action: 'ad_result.switches_changed',
    entityType: 'ad_result_setting',
    data: { platform, version: r.version, ...next },
  });
  // M16-12a part 2b: a key switched ON opens the never-tried no_click_id rows again (reopen.ts); M16-13c: so do Meta's website
  // leads switched on (an fbc may now be used)
  if (
    (next.send_phone_hash && !cur.sendPhoneHash) ||
    (next.send_email_hash && !cur.sendEmailHash) ||
    (platform === 'meta' && next.send_website_leads && !cur.sendWebsiteLeads)
  ) {
    const { dueAt } = await reopenNoClickIdRows(c.tx, c.clock.now(), platform);
    if (dueAt) await c.wake?.(c.tx, platform, dueAt);
  }
  return toSetting(r as SettingRow);
}

/**
 * On or off for one Location of the business. `changed_at` moves only when the value changes: switching a Location on starts it
 * from that moment (nothing older is sent).
 */
export async function setAdResultLocation(
  c: AdResultCtx,
  platform: AdPlatform,
  locationId: string,
  enabled: boolean,
): Promise<AdResultLocationSwitch> {
  if (!isAdPlatform(platform)) bad('platform', 'invalid');
  if (typeof enabled !== 'boolean') bad('enabled', 'invalid');
  // another business's Location answers like an unknown one (row level security)
  if (!isUuid(locationId) || !(await locationExists(c.tx, locationId))) bad('location_id', 'unknown');
  const cur = await c.tx.db
    .selectFrom('adresult.location_switch')
    .select(['enabled', 'changed_at'])
    .where('platform', '=', platform)
    .where('location_id', '=', locationId)
    .forUpdate()
    .executeTakeFirst();
  // the same value again changes nothing (no row and "on" is the same as on)
  if (cur ? cur.enabled === enabled : enabled)
    return {
      platform,
      locationId,
      enabled,
      changedAt: cur ? new Date(cur.changed_at) : c.clock.now(),
    };
  const now = c.clock.now();
  await c.tx.db
    .insertInto('adresult.location_switch')
    .values({ platform, location_id: locationId, enabled, changed_at: now })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'platform', 'location_id']).doUpdateSet({ enabled, changed_at: now }),
    )
    .execute();
  await audit(c.tx, {
    ...c.actor,
    action: enabled ? 'ad_result.location_on' : 'ad_result.location_off',
    entityType: 'location',
    entityId: locationId,
    data: { platform },
  });
  return { platform, locationId, enabled, changedAt: now };
}

async function switchOf(tx: TenantTx, platform: AdPlatform, locationId: string) {
  const r = await tx.db
    .selectFrom('adresult.location_switch')
    .select(['enabled', 'changed_at'])
    .where('platform', '=', platform)
    .where('location_id', '=', locationId)
    .executeTakeFirst();
  return r ? { platform, locationId, enabled: r.enabled, changedAt: new Date(r.changed_at) } : undefined;
}

/** The switch of one Location: no row means on (`changedAt` null). */
export async function adResultLocationOn(
  tx: TenantTx,
  platform: AdPlatform,
  locationId: string,
): Promise<{ enabled: boolean; changedAt: Date | null }> {
  const r = isUuid(locationId) ? await switchOf(tx, platform, locationId) : undefined;
  return r ? { enabled: r.enabled, changedAt: r.changedAt } : { enabled: true, changedAt: null };
}

/** The Locations a business switched for a platform (the others are on). */
export async function listAdResultLocations(
  tx: TenantTx,
  platform: AdPlatform,
): Promise<AdResultLocationSwitch[]> {
  if (!isAdPlatform(platform)) bad('platform', 'invalid');
  const rows = await tx.db
    .selectFrom('adresult.location_switch')
    .select(['location_id', 'enabled', 'changed_at'])
    .where('platform', '=', platform)
    .orderBy('location_id')
    .execute();
  return rows.map((r) => ({
    platform,
    locationId: r.location_id,
    enabled: r.enabled,
    changedAt: new Date(r.changed_at),
  }));
}

/** M16-12b: one change of the screen "What is sent": the mode (off or test), the switches and Locations, in one transaction. */
export interface AdResultSettingChange {
  mode?: 'off' | 'test';
  switches?: AdResultSwitches;
  locations?: { locationId: string; enabled: boolean }[];
}

/**
 * M16-12b: applies a change of the screen at the version the person read (412 when somebody saved in between). The setting row is
 * locked first, so a second save waits and then sees the new version. A change of a Location's switch also moves the version, so
 * two people who change Locations at once are told as well. Going live is `goLiveAdResults`, never this.
 */
export async function changeAdResultSetting(
  c: AdResultCtx,
  platform: AdPlatform,
  change: AdResultSettingChange,
  o: { expectedVersion?: number } = {},
): Promise<AdResultSetting> {
  if (!isAdPlatform(platform)) bad('platform', 'invalid');
  if (change.mode !== undefined && change.mode !== 'off' && change.mode !== 'test') bad('mode', 'invalid');
  const cur = await lockSetting(c, platform);
  checkVersion(cur, o.expectedVersion);
  let now = cur;
  if (change.switches) now = await setAdResultSwitches(c, platform, change.switches);
  if (change.mode !== undefined) now = await setAdResultMode(c, platform, change.mode);
  let moved = false;
  for (const l of change.locations ?? []) {
    const before = isUuid(l.locationId) ? await adResultLocationOn(c.tx, platform, l.locationId) : undefined;
    await setAdResultLocation(c, platform, l.locationId, l.enabled);
    if (before && before.enabled !== l.enabled) moved = true;
  }
  if (moved && now.version === cur.version) {
    const r = await c.tx.db
      .updateTable('adresult.setting')
      .set((eb) => ({ version: eb('version', '+', 1), updated_at: c.clock.now() }))
      .where('platform', '=', platform)
      .returning(COLUMNS)
      .executeTakeFirstOrThrow();
    now = toSetting(r as SettingRow);
  }
  return now;
}

/**
 * M16-12b: going live, at the version the person read. Only new events from now on are sent. Allowed without a connection (the
 * owner's rule: warn, never block): the results then wait and end too_old; the route says so with a warning.
 */
export async function goLiveAdResults(
  c: AdResultCtx,
  platform: AdPlatform,
  o: { expectedVersion?: number } = {},
): Promise<AdResultSetting> {
  if (!isAdPlatform(platform)) bad('platform', 'invalid');
  const cur = await lockSetting(c, platform);
  checkVersion(cur, o.expectedVersion);
  if (cur.mode === 'live') return cur;
  const r = await setAdResultMode(c, platform, 'live');
  await audit(c.tx, {
    ...c.actor,
    action: 'ad_result_setting.go_live',
    entityType: 'ad_result_setting',
    data: { platform, confirmed: true, version: r.version },
  });
  return r;
}

/**
 * A restore or a move (plan 6): every platform of the business goes off and loses its moments, so nothing old is sent and going
 * live is a new choice. Safe to repeat. No audit of its own: the restore records itself.
 */
export async function switchOffAfterRestore(tx: TenantTx, now: Date): Promise<number> {
  const r = await tx.db
    .updateTable('adresult.setting')
    .set((eb) => ({
      mode: 'off',
      live_since: null,
      test_since: null,
      version: eb('version', '+', 1),
      updated_at: now,
    }))
    .where((eb) =>
      eb.or([eb('mode', '<>', 'off'), eb('live_since', 'is not', null), eb('test_since', 'is not', null)]),
    )
    .returning('platform')
    .execute();
  return r.length;
}
