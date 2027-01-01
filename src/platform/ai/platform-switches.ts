// The platform operator's AI switches (PADR-110 points 2 and 8; Operational Impact): one platform-wide AI kill switch and one
// on/off switch per provider, set in the ops console and applied live, with no restart (owner, 2026-12-30).
//
// They are rows of platform.platform_setting (schema 103/107, already there: no migration), as whole numbers: 1 = on, 0 = off.
// How they are read follows the Unite host resolver (src/platform/settings/unite-hosts.ts): a short in-process cache, cleared at
// once by a change on this process. Unlike the Unite hosts, everything here FAILS CLOSED:
//   * no row means OFF (a fresh platform has AI off until an owner turns it on);
//   * a read that fails means everything OFF for that call (and nothing is cached, so the next call reads again);
//   * the cache is at most 30 seconds, so a kill switch stops AI calls (and queued auto-replies, which read the switches again
//     before they send) well within the minute of PADR-110 point 8.
import type { Clock } from '../clock/index.ts';
import type { Database, PlatformTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { AI_PROVIDERS, type AiProvider } from './types.ts';

/** The setting names. `platform` is the platform-wide kill switch. */
export const AI_PLATFORM_SETTING = {
  platform: 'ai_platform_enabled',
  anthropic: 'ai_provider_anthropic',
  openai: 'ai_provider_openai',
  gemini: 'ai_provider_gemini',
  openrouter: 'ai_provider_openrouter',
} as const satisfies Record<'platform' | AiProvider, string>;
export type AiPlatformSwitchName = keyof typeof AI_PLATFORM_SETTING;

export interface AiPlatformState {
  platformOn: boolean;
  providers: Record<AiProvider, boolean>;
  /** PADR-110 point 10: the automatic replies' vendor calls one business may make in a minute (an owner's value, live) */
  autoReplyPerMinute: number;
}

/** The platform value's name, and its value until an owner sets one. */
export const AI_AUTO_REPLY_PER_MINUTE_SETTING = 'ai_auto_reply_per_minute';
export const DEFAULT_AI_AUTO_REPLY_PER_MINUTE = 30;

export const AI_ALL_OFF: Readonly<AiPlatformState> = Object.freeze({
  platformOn: false,
  autoReplyPerMinute: DEFAULT_AI_AUTO_REPLY_PER_MINUTE,
  providers: Object.freeze(Object.fromEntries(AI_PROVIDERS.map((p) => [p, false]))) as Record<
    AiProvider,
    boolean
  >,
});

export interface AiPlatformSwitches {
  state(): Promise<AiPlatformState>;
  /** forget the cached values (after a change on this process) */
  invalidate(): void;
}

export const AI_SWITCH_CACHE_MS = 30_000;
const MAX_CACHE_MS = 30_000;

async function readRows(tx: PlatformTx): Promise<AiPlatformState> {
  const rows = await tx.db
    .selectFrom('platform.platform_setting')
    .select(['name', 'value_int'])
    .where('name', 'in', [...Object.values(AI_PLATFORM_SETTING), AI_AUTO_REPLY_PER_MINUTE_SETTING])
    .execute();
  const on = new Set(
    rows.filter((r) => r.value_int === 1 && r.name !== AI_AUTO_REPLY_PER_MINUTE_SETTING).map((r) => r.name),
  );
  const perMinute = rows.find((r) => r.name === AI_AUTO_REPLY_PER_MINUTE_SETTING)?.value_int;
  return {
    autoReplyPerMinute:
      typeof perMinute === 'number' && perMinute >= 1 ? perMinute : DEFAULT_AI_AUTO_REPLY_PER_MINUTE,
    platformOn: on.has(AI_PLATFORM_SETTING.platform),
    providers: Object.fromEntries(AI_PROVIDERS.map((p) => [p, on.has(AI_PLATFORM_SETTING[p])])) as Record<
      AiProvider,
      boolean
    >,
  };
}

export interface AiPlatformSwitchOptions {
  db: Pick<Database, 'withPlatform'>;
  clock: Clock;
  /** default 30 s, never more */
  cacheMs?: number | undefined;
  /** a failed read, as a code (the PostgreSQL code or 'read_failed'); never a value */
  onReadError?: ((code: string) => void) | undefined;
}

export function aiPlatformSwitchResolver(o: AiPlatformSwitchOptions): AiPlatformSwitches {
  const cacheMs = Math.min(Math.max(o.cacheMs ?? AI_SWITCH_CACHE_MS, 0), MAX_CACHE_MS);
  let cached: { at: number; state: AiPlatformState } | undefined;
  let generation = 0;
  return {
    async state() {
      const now = o.clock.now().getTime();
      if (cached && now - cached.at < cacheMs) return cached.state;
      const gen = generation;
      try {
        const state = await o.db.withPlatform(readRows);
        if (gen === generation) cached = { at: now, state };
        return state;
      } catch (e) {
        const code = (e as { code?: unknown } | null)?.code;
        o.onReadError?.(typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'read_failed');
        return AI_ALL_OFF;
      }
    },
    invalidate() {
      generation += 1;
      cached = undefined;
    },
  };
}

/** For tests: switches held in memory, changed at once. */
export function memoryAiPlatformSwitches(initial?: {
  platformOn?: boolean;
  providers?: Partial<Record<AiProvider, boolean>>;
  autoReplyPerMinute?: number;
}): AiPlatformSwitches & {
  set(name: AiPlatformSwitchName, on: boolean): void;
  setAutoReplyPerMinute(n: number): void;
  failReads(fail: boolean): void;
} {
  let state: AiPlatformState = {
    autoReplyPerMinute: initial?.autoReplyPerMinute ?? DEFAULT_AI_AUTO_REPLY_PER_MINUTE,
    platformOn: initial?.platformOn ?? false,
    providers: { ...AI_ALL_OFF.providers, ...initial?.providers },
  };
  let failing = false;
  return {
    async state() {
      if (failing) return AI_ALL_OFF;
      return { ...state, providers: { ...state.providers } };
    },
    invalidate() {},
    setAutoReplyPerMinute(n) {
      state = { ...state, autoReplyPerMinute: n };
    },
    set(name, on) {
      state =
        name === 'platform'
          ? { ...state, platformOn: on }
          : { ...state, providers: { ...state.providers, [name]: on } };
    },
    failReads(fail) {
      failing = fail;
    },
  };
}

/**
 * Turns one switch on or off, inside the caller's platform transaction (the console's activity-log row goes with it). Answers
 * the value before (null: never set, which reads as off) and after.
 */
export async function setAiPlatformSwitch(
  tx: PlatformTx,
  input: { name: AiPlatformSwitchName; on: boolean; operatorId: string; at: Date },
): Promise<{ before: boolean | null; after: boolean }> {
  if (!isUuid(input.operatorId)) throw new Error('operator id is not valid');
  const name = AI_PLATFORM_SETTING[input.name];
  if (!name) throw new Error('switch name is not valid');
  const value = input.on ? 1 : 0;
  const row = await tx.db
    .selectFrom('platform.platform_setting')
    .select('value_int')
    .where('name', '=', name)
    .forUpdate()
    .executeTakeFirst();
  await tx.db
    .insertInto('platform.platform_setting')
    .values({ name, value_int: value, value_text: null, changed_at: input.at, changed_by: input.operatorId })
    .onConflict((oc) =>
      oc.column('name').doUpdateSet({ value_int: value, changed_at: input.at, changed_by: input.operatorId }),
    )
    .execute();
  return { before: row ? row.value_int === 1 : null, after: input.on };
}
