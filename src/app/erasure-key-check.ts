// M12-20-F2 (rights audit, M3, and its re-check): a wrong or changed erasure key says nothing in daily work: no fingerprint
// matches, so an erased person could come back unseen. A wrong key can only come with new settings, so with a new start.
//  - At its start the API and the worker check the key per ERASURE (`erasureKeyStartCheck`): the businesses in a fixed order, the
//    newest 20 erasures of each configured key version, at most 50 businesses with erasures, within 10 seconds. One erasure that
//    fits, anywhere, proves the key right: start. In production they refuse to start only when at least 3 erasures could be
//    checked and not one fits (then the key itself is wrong); the message names the setting, never a value, and the rolling
//    deployment keeps the old copies running. Fewer than 3 and none fits, or some that do not fit beside one that does (a
//    damaged or moved-in erasure): start, and alarm with the count. A business that cannot be read is skipped with a warning.
//    After the time limit the check stops (no business is started after it): start, alarm what was found, and say so. Without erasures: quiet.
//    Erasures of a key version that is not configured cannot be checked: an alarm, never a refusal.
//  - The worker checks every business again every hour (`checkErasureKey`), an alarm only.
// The alarm is `retention.erasure_key_unfit` with `reason_code` fingerprint_key_wrong or fingerprint_key_missing. Configured older
// key versions stay valid. Never a key, a fingerprint or a value in the log.
import type { Database } from '../platform/db/index.ts';
import { uuidv7 } from '../platform/ids.ts';
import type { Logger } from '../platform/log/index.ts';
import {
  erasureKeyFitCounts,
  type FingerprintKeys,
  fingerprintKeysFit,
} from '../platform/retention/index.ts';
import { runnableTenantIds } from '../platform/tenancy/index.ts';

/** The newest erasures looked at per key version and key owner. */
export const ERASURE_KEY_SAMPLE = 20;
/** At the start: at most this many businesses with erasures, within this time. */
export const START_BUSINESSES = 50;
export const START_TIMEOUT_MS = 10_000;
/** At the start: refused only when at least this many erasures were checked and none fits. */
export const START_REFUSE_AFTER = 3;

export type ErasureKeyFit = Awaited<ReturnType<typeof fingerprintKeysFit>>;

/** One business, every hour. Throws when the business cannot be read (the caller logs that with its own code). */
export async function checkErasureKey(
  db: Database,
  keys: FingerprintKeys,
  tenantId: string,
  baseLog: Logger,
): Promise<ErasureKeyFit> {
  const fit = await db.withTenant(tenantId, (tx) =>
    fingerprintKeysFit(tx, keys, { latestPerKey: ERASURE_KEY_SAMPLE }),
  );
  if (fit === 'wrong' || fit === 'missing')
    baseLog.with({ tenantId, correlationId: uuidv7() }).error('retention.erasure_key_unfit', {
      reason_code: fit === 'wrong' ? 'fingerprint_key_wrong' : 'fingerprint_key_missing',
    });
  return fit;
}

export interface ErasureKeyStart {
  /** a reason to refuse the start (names the setting, never a value); undefined: start */
  refuse?: string;
  /** erasures these keys proved, and those they did not */
  fit: number;
  unfit: number;
  /** the check stopped at its time limit: the program starts, and it was said */
  incomplete: boolean;
}

/** The check at the start of the API and the worker; the caller refuses in production when `refuse` is set. */
export async function erasureKeyStartCheck(
  db: Database,
  keys: FingerprintKeys,
  baseLog: Logger,
  o: { businesses?: number; timeoutMs?: number } = {},
): Promise<ErasureKeyStart> {
  const log = baseLog.with({ tenantId: 'platform', correlationId: uuidv7() });
  const seen = { fit: 0, unfit: 0, businesses: 0, stopped: false, done: false };
  const run = async () => {
    const tenants = [...(await runnableTenantIds(db))].sort();
    for (const tenantId of tenants) {
      if (seen.stopped || seen.fit > 0 || seen.businesses >= (o.businesses ?? START_BUSINESSES)) break;
      try {
        const c = await db.withTenant(tenantId, (tx) => erasureKeyFitCounts(tx, keys, ERASURE_KEY_SAMPLE));
        if (seen.stopped) break; // an answer after the time limit is not counted
        if (c.fit + c.unfit > 0 || c.missingVersions.length > 0) seen.businesses++;
        seen.fit += c.fit;
        seen.unfit += c.unfit;
        const tenantLog = baseLog.with({ tenantId, correlationId: uuidv7() });
        if (c.unfit > 0)
          tenantLog.error('retention.erasure_key_unfit', {
            reason_code: 'fingerprint_key_wrong',
            count: c.unfit,
          });
        if (c.missingVersions.length > 0)
          tenantLog.error('retention.erasure_key_unfit', {
            reason_code: 'fingerprint_key_missing',
            count: c.missingVersions.length,
          });
      } catch (e) {
        // one business that cannot be read does not decide: skipped, said, the others go on
        baseLog
          .with({ tenantId, correlationId: uuidv7() })
          .warn('retention.erasure_key_check_failed', { error_code: errorCode(e) });
      }
    }
    seen.done = true;
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    run().catch((e) => {
      log.warn('retention.erasure_key_check_failed', { error_code: errorCode(e) });
      seen.done = true;
    }),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        seen.stopped = true;
        resolve();
      }, o.timeoutMs ?? START_TIMEOUT_MS);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
  seen.stopped = true; // nothing more is started, also when the race ended by the check itself
  const result: ErasureKeyStart = {
    fit: seen.fit,
    unfit: seen.unfit,
    incomplete: !seen.done,
  };
  if (result.incomplete) log.warn('retention.erasure_key_check_incomplete', { count: seen.businesses });
  if (!result.incomplete && seen.fit === 0 && seen.unfit >= START_REFUSE_AFTER)
    return {
      ...result,
      refuse:
        'CRM_ERASURE_FINGERPRINT_KEY does not fit any of the erasures checked: it is not the key they were made with',
    };
  if (seen.unfit > 0)
    log.error('retention.erasure_key_unfit', { reason_code: 'fingerprint_key_wrong', count: seen.unfit });
  return result;
}

const errorCode = (e: unknown): string => {
  const c = (e as { code?: unknown }).code;
  return typeof c === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(c) ? c.toLowerCase() : 'unknown';
};
