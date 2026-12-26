// M12-20-F2 (rights audit, M3): a wrong or changed erasure key says nothing in daily work: no fingerprint matches, so an erased
// person could come back unseen. A wrong key can only come with new settings, so with a new start:
//  - at its start the API and the worker check the key against the erasures of the businesses (`erasureKeyStartCheck`), the same
//    check a restore makes (`fingerprintKeysFit`), bounded: at most 50 businesses with erasures, the newest 20 erasures of each
//    key version, within 10 seconds. In production they refuse to start when not one business fits (the key itself is wrong)
//    or when erasures need a key version that is not configured (one was dropped), naming the setting and the version, never a
//    value; the rolling deployment then keeps the old copies running. When only some businesses do not fit (one business's data
//    is the problem, for example after a move) the program starts and the alarm names the count. Without erasures: quiet.
//    A check that cannot finish in time: the program starts, and says so.
//  - the worker checks every business again every hour (`checkErasureKey`), an alarm only.
// An unfit business is `retention.erasure_key_unfit` with `reason_code` fingerprint_key_wrong or fingerprint_key_missing.
// Configured older key versions stay valid. Never a key, a fingerprint or a value in the log.
import type { Database } from '../platform/db/index.ts';
import { uuidv7 } from '../platform/ids.ts';
import type { Logger } from '../platform/log/index.ts';
import {
  erasureKeyVersionsUsed,
  type FingerprintKeys,
  fingerprintKeysFit,
} from '../platform/retention/index.ts';
import { runnableTenantIds } from '../platform/tenancy/index.ts';

/** The newest erasures looked at per key version and key owner: a key that does not fit fails on the first one. */
export const ERASURE_KEY_SAMPLE = 20;
/** At the start: at most this many businesses with erasures, within this time. */
export const START_BUSINESSES = 50;
export const START_TIMEOUT_MS = 10_000;

export type ErasureKeyFit = Awaited<ReturnType<typeof fingerprintKeysFit>>;

/** One business. Throws when the business cannot be read (the caller logs that with its own code). */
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
  /** a reason to refuse the start (names the setting and a version number, never a value); undefined: start */
  refuse?: string;
  fit: number;
  wrong: number;
  /** the check did not finish (time or an error): the program starts, and it was said */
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
  const limit = o.businesses ?? START_BUSINESSES;
  const seen = { fit: 0, wrong: 0, missingIn: 0, missing: new Set<number>(), done: false };
  const run = async () => {
    for (const tenantId of await runnableTenantIds(db)) {
      if (seen.fit + seen.wrong + seen.missingIn >= limit) break;
      const fit = await checkErasureKey(db, keys, tenantId, baseLog);
      if (fit === 'fit') seen.fit++;
      if (fit === 'wrong') seen.wrong++;
      if (fit === 'missing') {
        seen.missingIn++;
        for (const v of await db.withTenant(tenantId, (tx) => erasureKeyVersionsUsed(tx)))
          if (!keys.versions.includes(v)) seen.missing.add(v);
      }
    }
    seen.done = true;
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      run(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, o.timeoutMs ?? START_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch {
    // a business that cannot be read: the check is incomplete, and that is said below
  } finally {
    clearTimeout(timer);
  }
  const result = { fit: seen.fit, wrong: seen.wrong, incomplete: !seen.done };
  if (seen.missing.size > 0)
    return {
      ...result,
      refuse: `CRM_ERASURE_FINGERPRINT_KEY: erasures need key version ${[...seen.missing].sort((a, b) => a - b).join(', ')}, which is not configured; give that version again beside the current key`,
    };
  // only a finished check proves that the key fits nobody; an unfinished one starts and says so
  if (seen.done && seen.wrong > 0 && seen.fit === 0)
    return {
      ...result,
      refuse:
        'CRM_ERASURE_FINGERPRINT_KEY does not fit the erasures of any business: it is not the key they were made with',
    };
  if (seen.wrong > 0)
    log.error('retention.erasure_key_unfit', { reason_code: 'fingerprint_key_wrong', count: seen.wrong });
  if (result.incomplete)
    log.warn('retention.erasure_key_check_incomplete', { count: seen.fit + seen.wrong + seen.missingIn });
  return result;
}
