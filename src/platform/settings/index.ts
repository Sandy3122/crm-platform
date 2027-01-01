// Platform settings and platform app keys of the operator console (M17-20, PADR-102). Our own platform data, not a business's:
//  * a platform setting is a number an owner changes in the console (today the sign-up daily limit). No row = the deployment
//    setting, so a fresh platform behaves as before; the reader runs inside the caller's transaction (signup checks its daily
//    limit in the same transaction that counts the day's sign-ups);
//  * a platform app key (the Meta app secret, the Google sign-in secret, ...) goes into the secret store at the platform scope;
//    the database keeps the store's opaque reference and the change time, never the value, and nothing here ever reads a value
//    back (the store's `reveal` is not called): the console shows "set / not set" and the date only.
import type { Database, PlatformTx, Tx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { newSecretRef, PLATFORM_SECRET_SCOPE, type SecretRef, type SecretStore } from '../secrets/index.ts';

/** The deployment's sign-up daily limit when CRM_SIGNUP_DAILY_CAP is not set (src/app/signup.ts). */
export const DEFAULT_SIGNUP_DAILY_CAP = 50;

export const PLATFORM_SETTINGS = {
  signup_daily_cap: { min: 0, max: 100_000 },
  // M15-IX group B (PADR-111 point 3): how long a media link lives, and how many fetches it allows (no row = the defaults below)
  media_link_minutes: { min: 5, max: 1_440 },
  media_link_fetches: { min: 1, max: 100 },
  // M15-IX-5 (PADR-109 point 6): the inbox search's bounds, read live on every search (no restart). The message-text window
  // never grows past two years (a bigger scan is the token table's job, point 7); the minimum length never drops below 3.
  inbox_search_window_days: { min: 1, max: 730 },
  inbox_search_min_chars: { min: 3, max: 20 },
  // M15-IX group C (PADR-110 point 10): the automatic replies' vendor calls one business may make in a minute (no row = 30)
  ai_auto_reply_per_minute: { min: 1, max: 10_000 },
} as const;

/** PADR-111 point 3: a media link lives 60 minutes and answers 5 fetches until an owner changes them (operator console, live). */
export const DEFAULT_MEDIA_LINK_MINUTES = 60;
export const DEFAULT_MEDIA_LINK_FETCHES = 5;
export type PlatformSettingName = keyof typeof PLATFORM_SETTINGS;

/** A setting's value, or null when no owner has set it (the caller then uses the deployment setting). */
export async function readPlatformSetting(tx: Tx, name: PlatformSettingName): Promise<number | null> {
  const row = await tx
    .selectFrom('platform.platform_setting')
    .select('value_int')
    .where('name', '=', name)
    .executeTakeFirst();
  return row ? row.value_int : null;
}

/** The sign-up daily limit in force: the owner's value when set, else the deployment's `CRM_SIGNUP_DAILY_CAP`. */
export async function effectiveSignupDailyCap(tx: Tx, deploymentValue: number): Promise<number> {
  return (await readPlatformSetting(tx, 'signup_daily_cap')) ?? deploymentValue;
}

/** PADR-109 point 6: message text of the last 180 days, and at least 3 characters, until an owner sets other values. */
export const DEFAULT_INBOX_SEARCH_WINDOW_DAYS = 180;
export const DEFAULT_INBOX_SEARCH_MIN_CHARS = 3;

export interface InboxSearchLimits {
  windowDays: number;
  minChars: number;
}

/**
 * The inbox search's bounds in force, read in the caller's transaction on every search, so an owner's change applies to the
 * next search (no restart, no cache). A stored value outside today's range (the range narrowed later) falls back to the default.
 */
export async function inboxSearchLimits(tx: Tx): Promise<InboxSearchLimits> {
  const rows = await tx
    .selectFrom('platform.platform_setting')
    .select(['name', 'value_int'])
    .where('name', 'in', ['inbox_search_window_days', 'inbox_search_min_chars'])
    .execute();
  const settingOf = (name: 'inbox_search_window_days' | 'inbox_search_min_chars', fallback: number) => {
    const v = rows.find((r) => r.name === name)?.value_int;
    const rule = PLATFORM_SETTINGS[name];
    return typeof v === 'number' && v >= rule.min && v <= rule.max ? v : fallback;
  };
  return {
    windowDays: settingOf('inbox_search_window_days', DEFAULT_INBOX_SEARCH_WINDOW_DAYS),
    minChars: settingOf('inbox_search_min_chars', DEFAULT_INBOX_SEARCH_MIN_CHARS),
  };
}

export class PlatformSettingInputError extends Error {
  readonly field: string;
  constructor(field: string) {
    super(`${field} is not valid`);
    this.field = field;
  }
}

/** Sets a setting (insert or update), inside the caller's platform transaction (the console's activity-log row goes with it). */
export async function setPlatformSetting(
  tx: PlatformTx,
  input: { name: PlatformSettingName; value: number; operatorId: string; at: Date },
): Promise<void> {
  const rule = PLATFORM_SETTINGS[input.name];
  if (!rule || !Number.isInteger(input.value) || input.value < rule.min || input.value > rule.max)
    throw new PlatformSettingInputError('value');
  if (!isUuid(input.operatorId)) throw new PlatformSettingInputError('operator');
  await tx.db
    .insertInto('platform.platform_setting')
    .values({ name: input.name, value_int: input.value, changed_at: input.at, changed_by: input.operatorId })
    .onConflict((oc) =>
      oc.column('name').doUpdateSet({
        value_int: input.value,
        changed_at: input.at,
        changed_by: input.operatorId,
      }),
    )
    .execute();
}

/**
 * The platform app keys an owner may put into the secret store from the console, with the deployment setting each one stands
 * for and the shortest value accepted (the same lower bound the configuration loader checks).
 */
export const PLATFORM_KEYS = {
  meta_app_secret: { env: 'CRM_META_APP_SECRET', minLength: 16 },
  meta_verify_token: { env: 'CRM_META_VERIFY_TOKEN', minLength: 16 },
  google_oauth_client_secret: { env: 'CRM_GOOGLE_OAUTH_CLIENT_SECRET', minLength: 16 },
  webhook_park_key: { env: 'CRM_WEBHOOK_PARK_KEY', minLength: 32 },
  smtp_password: { env: 'CRM_SMTP_PASSWORD', minLength: 8 },
} as const;
export type PlatformKeyName = keyof typeof PLATFORM_KEYS;
export const isPlatformKeyName = (name: string): name is PlatformKeyName =>
  Object.hasOwn(PLATFORM_KEYS, name);

/** What the console may know of a key: whether it is in the store and since when. Never the value or the reference. */
export interface PlatformKeyState {
  name: PlatformKeyName;
  set: boolean;
  changedAt: string | null;
  /** the deployment's own setting for it is present (the running platform reads that one until the switch-over, M15) */
  inDeployment: boolean;
}

export async function platformKeyStates(
  tx: PlatformTx,
  inDeployment: (name: PlatformKeyName) => boolean,
): Promise<PlatformKeyState[]> {
  const rows = await tx.db.selectFrom('platform.platform_key').select(['name', 'changed_at']).execute();
  const byName = new Map(rows.map((r) => [r.name, r.changed_at]));
  return (Object.keys(PLATFORM_KEYS) as PlatformKeyName[]).map((name) => {
    const at = byName.get(name);
    return {
      name,
      set: at !== undefined,
      changedAt: at ? at.toISOString() : null,
      inDeployment: inDeployment(name),
    };
  });
}

/** A value the store would refuse, or one shorter than the key's rule: refused before anything is stored. */
export function checkPlatformKeyValue(name: PlatformKeyName, value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= PLATFORM_KEYS[name].minLength &&
    value.length <= 4096 &&
    !/\s/.test(value)
  );
}

/**
 * Puts a key into the secret store at the platform scope. The store is written OUTSIDE any database transaction, so a rolled-back
 * transaction can never leave a value in the store that no row names (the orphan report only looks at businesses):
 *  * a new key: its row with a new reference first (committed), then the value at that reference; when the store refuses, the
 *    row is removed again, so the console never shows "set" for a key that is not in the store;
 *  * a known key: the value replaced behind its reference (`rotate`) first, then the change time.
 * Answers the state only. The value is never logged, returned or stored in the database.
 */
export async function savePlatformKey(
  db: Pick<Database, 'withPlatform'>,
  store: SecretStore,
  input: { name: PlatformKeyName; value: string; operatorId: string; at: Date },
): Promise<{ name: PlatformKeyName; set: true; changedAt: string }> {
  if (!isPlatformKeyName(input.name)) throw new PlatformSettingInputError('name');
  if (!checkPlatformKeyValue(input.name, input.value)) throw new PlatformSettingInputError('value');
  if (!isUuid(input.operatorId)) throw new PlatformSettingInputError('operator');
  const known = await db.withPlatform(({ db: tx }) =>
    tx
      .selectFrom('platform.platform_key')
      .select('secret_ref')
      .where('name', '=', input.name)
      .executeTakeFirst(),
  );
  if (known) {
    await store.rotate(known.secret_ref as SecretRef, input.value, PLATFORM_SECRET_SCOPE);
    await db.withPlatform(({ db: tx }) =>
      tx
        .updateTable('platform.platform_key')
        .set({ changed_at: input.at, changed_by: input.operatorId })
        .where('name', '=', input.name)
        .execute(),
    );
  } else {
    const ref = newSecretRef(`platform_key.${input.name}`);
    // a second owner saving the same new key at once fails here (primary key), before anything reaches the store
    await db.withPlatform(({ db: tx }) =>
      tx
        .insertInto('platform.platform_key')
        .values({
          name: input.name,
          secret_ref: ref,
          created_at: input.at,
          changed_at: input.at,
          changed_by: input.operatorId,
        })
        .execute(),
    );
    try {
      await store.putAt(PLATFORM_SECRET_SCOPE, ref, input.value);
    } catch (e) {
      await db.withPlatform(({ db: tx }) =>
        tx
          .deleteFrom('platform.platform_key')
          .where('name', '=', input.name)
          .where('secret_ref', '=', ref)
          .execute(),
      );
      throw e;
    }
  }
  return { name: input.name, set: true, changedAt: input.at.toISOString() };
}

export {
  checkUniteHost,
  setUniteHost,
  UNITE_BUILT_IN_SANDBOX_URL,
  UNITE_DOMAINS,
  UNITE_ENVIRONMENTS,
  UNITE_HOST_CACHE_MS,
  UNITE_HOST_SETTING,
  type UniteEnvironment,
  type UniteHostProblem,
  UniteHostRefused,
  type UniteHostResolver,
  type UniteHostResolverOptions,
  type UniteHostSource,
  type UniteHostView,
  uniteHostResolver,
} from './unite-hosts.ts';
