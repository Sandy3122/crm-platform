// M15 re-audit (MEDIUM): a changed or wrong CRM_DEPLOYMENT_ID makes every secret another deployment's. The store refuses those
// with their own code (never not_found), but nothing would work: so the API, the worker and the operations commands look at the
// start, as src/app/erasure-key-check.ts does: references in use, businesses in a fixed order (by id) and references in a fixed
// order, at most SECRET_CHECK_REFS looked at within SECRET_CHECK_TIMEOUT_MS. For each the tag `crm:deployment` is read (never the
// value). It goes on past removed, unreadable, odd and other ones until one of ours is found or a limit is reached.
//  * One of ours anywhere: start (others seen before it: alarm `secrets.deployment_mixed`, a damaged or moved-in secret).
//  * REFUSE only when the check finished (all references in use up to SECRET_CHECK_REFS), at least REFUSE_AT others were found
//    and none is ours, naming the setting. The files carry the
//    same id in their names (src/platform/files/s3.ts), so this covers them too.
//  * Fewer than REFUSE_AT others and none of ours, or cut off by the time limit with others seen: start and alarm
//    (`secrets.deployment_unconfirmed`, with the count). Starting is safe: a secret of another deployment answers its own code
//    (never not_found), so no row is cleared for it. One damaged tag never stops every start.
//  * None found, a business that cannot be read, a store that does not answer (with the IAM condition another deployment's
//    secret answers AccessDenied, which is that), or the time limit: start; said in the log.
// Only with the AWS store; the local stores have no deployment.
import type { Database } from '../platform/db/index.ts';
import { uuidv7 } from '../platform/ids.ts';
import type { Logger } from '../platform/log/index.ts';
import type { SecretRef } from '../platform/secrets/index.ts';
import { runnableTenantIds } from '../platform/tenancy/index.ts';
import { referencesInUse } from './secret-references.ts';

export const SECRET_CHECK_REFS = 50;
/** others found, none of ours, the check finished: refuse */
export const REFUSE_AT = 3;
export const SECRET_CHECK_TIMEOUT_MS = 10_000;

/** The two things of the AWS store the check needs. */
export interface DeploymentTagged {
  readonly deployment: string;
  deploymentOf(ref: SecretRef): Promise<string | null | undefined>;
}

export interface SecretStoreStart {
  /** a reason to refuse the start (names the setting, never a value); undefined: start */
  refuse?: string;
  ours: number;
  others: number;
  incomplete: boolean;
}

const errorCode = (e: unknown): string => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(c) ? c : 'unknown';
};

export async function secretStoreStartCheck(
  db: Database,
  store: DeploymentTagged,
  baseLog: Logger,
  o: { refs?: number; timeoutMs?: number } = {},
): Promise<SecretStoreStart> {
  const log = baseLog.with({ tenantId: 'platform', correlationId: uuidv7() });
  const want = o.refs ?? SECRET_CHECK_REFS;
  const seen = { ours: 0, others: 0, looked: 0, stopped: false, done: false };
  const settled = () => seen.ours > 0; // only one of ours ends the look early; others are counted to the end
  const run = async () => {
    const tenants = [...(await runnableTenantIds(db))].sort();
    for (const tenantId of tenants) {
      if (seen.stopped || settled() || seen.looked >= want) break;
      let refs: string[];
      try {
        refs = await db.withTenant(tenantId, (tx) => referencesInUse(tx, want - seen.looked));
      } catch (e) {
        baseLog
          .with({ tenantId, correlationId: uuidv7() })
          .warn('secrets.deployment_check_failed', { error_code: errorCode(e) });
        continue;
      }
      for (const ref of refs) {
        if (seen.stopped || settled() || seen.looked >= want) break;
        seen.looked++;
        try {
          const d = await store.deploymentOf(ref as SecretRef);
          if (seen.stopped) break; // an answer after the time limit is not counted
          if (d === undefined) continue; // not there: says nothing about the id
          if (d === store.deployment) seen.ours++;
          else seen.others++;
        } catch (e) {
          log.warn('secrets.deployment_check_failed', { error_code: errorCode(e) });
        }
      }
    }
    seen.done = true;
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    run().catch((e) => {
      log.warn('secrets.deployment_check_failed', { error_code: errorCode(e) });
      seen.done = true;
    }),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        seen.stopped = true;
        resolve();
      }, o.timeoutMs ?? SECRET_CHECK_TIMEOUT_MS);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
  seen.stopped = true;
  const result: SecretStoreStart = { ours: seen.ours, others: seen.others, incomplete: !seen.done };
  if (seen.done && seen.ours === 0 && seen.others >= REFUSE_AT)
    result.refuse =
      'CRM_DEPLOYMENT_ID is not the deployment of the secrets in use (every one checked carries another): set the id this database belongs to. The files are named with the same id.';
  else if (seen.others > 0 && seen.ours > 0) log.error('secrets.deployment_mixed', { count: seen.others });
  else if (seen.others > 0) log.error('secrets.deployment_unconfirmed', { count: seen.others });
  if (result.incomplete) log.warn('secrets.deployment_check_incomplete', { count: seen.looked });
  return result;
}
