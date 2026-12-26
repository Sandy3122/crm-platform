// The maintenance jobs of operations as ONE function each (M17-20, PADR-102: "the panel calls the SAME functions; the commands
// stay as a fallback and for tests"). The terminal commands in tools/ops/ and the operator console's Maintenance page both call
// these, so a preview (dry run) and a run do exactly the same in both places. Each answers ids, codes and counts only.
//   clear-erased-messages   clearErasedMessages      (dry run, then run)
//   backfill-role-templates backfillRoleTemplatesRun (dry run, then run)
//   renew-feed              renewFeedRun             (one business or all; dry run, then run)
//   ad-results-stop         adResultsStopRun         (preview, stop or resume one ad platform; one business or all)
//   lead-lines              leadCheck                (after a move: which leads did not come by themselves; reads only)
// secret-orphans (src/app/secret-orphans.ts) and clear-ip-allowlist (src/platform/security) already were one function each.
import {
  type AdResultStopReason,
  type AdResultStopScope,
  adResultSendKind,
  adResultStopState,
  adResultStopTarget,
  resumeAdResults,
  stopAdResults,
} from '../modules/adresult/index.ts';
import { existingInquiries, inquiriesOfLeads } from '../modules/inquiry/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Database } from '../platform/db/index.ts';
import { type RenewedFeed, renewFeeds } from '../platform/feed/index.ts';
import {
  type BackfillResult,
  backfillRoleTemplates,
  type PermissionCatalogue,
} from '../platform/policy/index.ts';
import {
  type LeadsNotHere,
  leadsNotHere,
  type OpenUntil,
  openUntilAtOpening,
} from '../platform/restore/leads-left.ts';
import { fingerprintKeys } from '../platform/retention/index.ts';
import { existingTenantIds, runnableTenantIds } from '../platform/tenancy/index.ts';
import { WorkRegistry } from '../platform/work/index.ts';
import { clearEarlierErased, type EarlierErasedResult } from './message-erasure.ts';

/** Who runs a job, for the audit rows inside each business: a short code (never a name), a ticket code, one correlation id. */
export interface MaintenanceWho {
  operator: string;
  ticket: string;
  correlationId: string;
}

/** A job refused before anything changed: a short code the command prints and the console shows. */
export class MaintenanceRefused extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** clear-erased-messages (M12-21): per running business, the raw and queued messages of people erased earlier. */
export async function clearErasedMessages(
  d: { db: Database; clock: Clock; fingerprintRootKey: Buffer | undefined },
  o: MaintenanceWho & { dryRun: boolean },
): Promise<EarlierErasedResult[]> {
  if (!d.fingerprintRootKey) throw new MaintenanceRefused('no_fingerprint_key');
  return clearEarlierErased(d.db, d.clock, {
    tenantIds: await runnableTenantIds(d.db),
    keys: fingerprintKeys(d.fingerprintRootKey),
    dryRun: o.dryRun,
    operator: o.operator,
    ticket: o.ticket,
    correlationId: o.correlationId,
  });
}

/** backfill-role-templates: the role templates every running business should have, with this deployment's catalogue. */
export async function backfillRoleTemplatesRun(
  db: Database,
  catalogue: PermissionCatalogue,
  o: MaintenanceWho & { dryRun: boolean },
): Promise<BackfillResult[]> {
  return backfillRoleTemplates(db, {
    tenantIds: await runnableTenantIds(db),
    operator: o.operator,
    ticket: o.ticket,
    catalogue,
    correlationId: o.correlationId,
    dryRun: o.dryRun,
  });
}

/** renew-feed: a new change-feed id for one business (or every business). A dry run says how many; nothing changes. */
export async function renewFeedRun(
  db: Database,
  o: MaintenanceWho & { tenantId?: string; dryRun: boolean },
): Promise<{ count: number; results: RenewedFeed[] }> {
  const existing = await existingTenantIds(db);
  const tenantIds = o.tenantId === undefined ? existing : existing.filter((id) => id === o.tenantId);
  if (tenantIds.length === 0) throw new MaintenanceRefused('no_such_business');
  if (o.dryRun) return { count: tenantIds.length, results: [] };
  return {
    count: tenantIds.length,
    results: await renewFeeds(db, {
      tenantIds,
      operator: o.operator,
      ticket: o.ticket,
      correlationId: o.correlationId,
    }),
  };
}

export type AdResultsStopLine = {
  businessId: string;
  outcome: 'would_stop' | 'stopped' | 'resumed' | 'unchanged' | 'failed';
  /** results still open for the platform (preview only) */
  open?: number;
};

/**
 * ad-results-stop (M16-12a part 2b): stops (or resumes) sending results to one ad platform, for one business or every running
 * business. `preview` lists the businesses that have a setting for the platform and their open results; nothing changes.
 */
export async function adResultsStopRun(
  db: Database,
  clock: Clock,
  o: {
    platform: 'meta' | 'google';
    reason: AdResultStopReason;
    operator: string;
    correlationId: string;
    tenantId?: string;
    mode: 'preview' | 'stop' | 'resume';
  },
): Promise<AdResultsStopLine[]> {
  const registry = new WorkRegistry();
  registry.register(adResultSendKind({ clock, registry: () => registry }));
  const scope: AdResultStopScope = o.tenantId ? 'business' : 'platform';
  const all = await runnableTenantIds(db);
  const tenantIds = o.tenantId ? all.filter((id) => id === o.tenantId) : all;
  if (o.tenantId && tenantIds.length === 0) throw new MaintenanceRefused('no_such_business');
  const out: AdResultsStopLine[] = [];
  for (const businessId of tenantIds) {
    try {
      const line = await db.withTenant(businessId, async (tx): Promise<AdResultsStopLine | null> => {
        const target = await adResultStopTarget(tx, o.platform);
        if (!target.hasSetting) return null;
        if (o.mode === 'preview') return { businessId, outcome: 'would_stop', open: target.open };
        const s = {
          platform: o.platform,
          scope,
          reason: o.reason,
          operator: o.operator,
          correlationId: o.correlationId,
        };
        const changed =
          o.mode === 'resume'
            ? await resumeAdResults(tx, registry, clock, s)
            : await stopAdResults(tx, clock.now(), s);
        return { businessId, outcome: changed ? (o.mode === 'resume' ? 'resumed' : 'stopped') : 'unchanged' };
      });
      if (line) out.push(line);
    } catch {
      out.push({ businessId, outcome: 'failed' });
    }
  }
  return out;
}

/** The switches of one business (the console's "Switches" card): whether each ad platform runs, is stopped, or has no setting. */
export async function businessSwitches(
  db: Database,
  clock: Clock,
  tenantId: string,
): Promise<{ adResultsMeta: string; adResultsGoogle: string }> {
  const now = clock.now();
  return db.withTenant(tenantId, async (tx) => ({
    adResultsMeta: await adResultStopState(tx, 'meta', now),
    adResultsGoogle: await adResultStopState(tx, 'google', now),
  }));
}

/**
 * lead-lines (M12-02c): after a moved business was opened, which leads that should have come by themselves did not, and until
 * when an opening still finds every lead of the gap. Reads only.
 */
export async function leadCheck(
  db: Database,
  tenantId: string,
): Promise<{ notHere: LeadsNotHere | null; openUntil: OpenUntil | null }> {
  const notHere = await leadsNotHere({ db, leads: { inquiriesOfLeads, existingInquiries } }, tenantId);
  return { notHere, openUntil: await openUntilAtOpening(db, tenantId) };
}

/**
 * ops-config: the deployment's settings an owner may see, by name. An allow-list of values that are not secret (hosts, ports,
 * limits, switches); a key, password or token is never in it, only whether it is set.
 */
export function opsConfigView(config: {
  production?: boolean | undefined;
  db: { host: string; port: number; database: string };
  http: { opsHost?: string | undefined; publicBaseUrl?: string | undefined };
  signup?:
    | { dailyCap?: number; mailsPerHour?: number; countries?: string[]; hostingCountry?: string }
    | undefined;
  smtp?: { host: string; port: number; tls: string } | undefined;
  meta?: { appId?: string | undefined; graphVersion: string } | undefined;
  googleOAuth?: unknown;
  googleAdsLists?: boolean;
  adResultsStopped?: readonly string[];
  identity?: unknown;
  secondFactorKey?: unknown;
  retention: { fingerprintRootKey?: unknown };
}): { name: string; value: string }[] {
  const set = (v: unknown) => (v ? 'set' : 'not set');
  const rows: [string, string | number | boolean | undefined][] = [
    ['environment', config.production ? 'production' : 'not production'],
    ['database', `${config.db.database} on ${config.db.host}:${config.db.port}`],
    ['operator console address', config.http.opsHost],
    ['public address', config.http.publicBaseUrl],
    ['sign-up daily limit (deployment)', config.signup?.dailyCap],
    ['sign-up e-mails per hour', config.signup?.mailsPerHour],
    ['sign-up countries', config.signup?.countries?.join(', ')],
    ['hosting country', config.signup?.hostingCountry],
    ['mail server', config.smtp ? `${config.smtp.host}:${config.smtp.port} (${config.smtp.tls})` : undefined],
    ['Meta app id', config.meta?.appId],
    ['Meta Graph version', config.meta?.graphVersion],
    ['Google sign-in', set(config.googleOAuth)],
    ['Google Ads lists', config.googleAdsLists ? 'on' : 'off'],
    ['ad results stopped', config.adResultsStopped?.join(', ') || 'none'],
    ['identity keys', set(config.identity)],
    ['second factor key', set(config.secondFactorKey)],
    ['erasure fingerprint key', set(config.retention.fingerprintRootKey)],
  ];
  return rows.map(([name, value]) => ({ name, value: value === undefined ? 'not set' : String(value) }));
}
