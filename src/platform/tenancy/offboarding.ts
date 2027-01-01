// Offboarding with the human gate (PADR-031 steps 1-5, M11-14; PADR-045, 048, 081, 097). A person's decision, never
// automatic: only a platform operator runs these, through tools/ops/offboard-tenant.ts, with an operator handle and a
// ticket (short codes). Each step is refused until the previous one is recorded on the tenant row:
//   1 request  the verified request; refused while a retention hold is open
//   2 freeze   state offboarding (service clients disabled, staff sessions other than the admins' ended; the claim then
//              serves only the export kinds, the API only the export routes to admins)
//   3 export   the PADR-030 export, queued for the tenant admin the operator names; the files reach the admin only
//              through the API (the file gate)
//   4 confirm  the admin's confirmation of receipt: the SHA-256 of the manifest they downloaded must equal the step 3
//              export's, and (M12-05) every file of the export is read back and must be as the manifest says; then the
//              30-day wait (platform clock)
//   5 delete   refused before the wait ends or while a hold is open, and (M11-18) until the operator accepts, by a
//              separate flag, that the data the export does not carry is lost (export_incomplete); before the first row
//              goes, every file of the export is read back once more (export_damaged: step 3 then makes another); resumable and
//              idempotent: outside systems first
//              (while their ids are still in rows), the tenant's files, every tenant table children first (one table per
//              transaction, through the deletion role), then the tombstone
//              (state deleted); then the sign-ins nobody else uses (unused-identities.ts, M12-09). Kept: the tenant row, bundles, invoices and payments (PADR-097), retention holds and the
//              offboarding events.
// Three layers say the same order: here (OffboardingRefused before any write), the write itself (it names the step and
// state it expects), and the database (provisioner_lifecycle and tenant_lifecycle_guard, migration of M11-14).
// Every step writes one row into platform.tenant_offboarding_event (codes, ids and counts only), which outlives the
// tenant's own audit trail. Nothing here logs or prints a name, an address or a number.
import { audit } from '../audit/index.ts';
import { type Clock, systemClock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import {
  EXPORT_FORMAT_VERSION,
  type ExportManifest,
  manifestDigest,
  readExport,
  type WaitingMessages,
} from '../export/core.ts';
import { retireExport } from '../export/kind.ts';
import { type NotExportedCategory, notExportedIn } from '../export/not-exported.ts';
import { requestExport } from '../export/request.ts';
import { exportIsWhole } from '../export/verify.ts';
import type { Files } from '../files/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import {
  ADMIN_TIER_PERMISSIONS,
  type PermissionCatalogue,
  platformPermissions,
  tenantWideHolders,
} from '../policy/index.ts';
import type { SecretStore } from '../secrets/index.ts';
import type { WorkRegistry } from '../work/index.ts';
import { mayReceiveExport } from './export-admin.ts';
import { LifecycleLockBusy, lifecycleLock, withSecondTry } from './lifecycle-lock.ts';
import { moveFinished, moveMarkOf } from './moved-out.ts';

/** PADR-031 step 4: the waiting period after the admin confirms the export (owner default, 2026-12-22) */
export const OFFBOARDING_WAIT_DAYS = 30;
const DAY_MS = 86_400_000;
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** The rows a deleted tenant keeps (PADR-097: the invoice records; PADR-042: holds; PADR-031: the exit record). */
export const KEPT_TABLES: readonly string[] = [
  'platform.tenant_bundle',
  'platform.tenant_invoice',
  'platform.tenant_bundle_payment',
  'platform.retention_hold',
  'platform.tenant_offboarding_event',
];

/** The outside step that removes the secrets of setups that never finished (src/app/offboarding.ts). */
export const SETUP_REQUESTS = 'setup_requests';
/** M12-12b: the outside step that removes the signing keys of webhook endpoints, each with its row. */
export const WEBHOOK_KEYS = 'webhook_keys';
/** M16 C0: the outside step that removes the token of every connection to Meta and Google, secret first, then the reference. */
export const AD_RESULT_CONNECTIONS = 'ad_result_connections';
/** M15-IX group C: the outside step that removes a business's own AI keys, the secret first, then the row. */
export const AI_KEYS = 'ai_keys';
/** M12-06c: named when the secret store fails at the last call, the one that removes everything it holds for the tenant. */
export const SECRET_STORE = 'secret_store';
/**
 * M12-07: tables whose rows are the only place that names a secret, and the step that removes it. A row goes only once it
 * names none; a webhook key always names one, so that table must already be empty.
 */
const NAMES_A_SECRET: ReadonlyMap<string, string> = new Map([
  ['inbound.connection_request', SETUP_REQUESTS],
  ['inbound.meta_page_request', SETUP_REQUESTS],
  ['platform.webhook_key', WEBHOOK_KEYS],
  ['adresult.connection', AD_RESULT_CONNECTIONS],
  // M16-14c: a Google pick in progress (secret_ref); the same outside step removes it
  ['adresult.google_sign_in', AD_RESULT_CONNECTIONS],
  // M15-IX group C: an AI key always names one, so the table must already be empty
  ['ai.provider_key', AI_KEYS],
]);
/** Looked at again just before the tombstone: a worker that stood still can write these after their table was emptied. */
const WRITTEN_LATE = [
  ['inbound.connection_request', SETUP_REQUESTS],
  ['inbound.meta_page_request', SETUP_REQUESTS],
  ['inbound.whatsapp_connection', 'whatsapp'],
  ['inbound.meta_page_connection', 'meta_pages'],
  ['platform.webhook_key', WEBHOOK_KEYS],
  ['adresult.connection', AD_RESULT_CONNECTIONS],
  ['adresult.google_sign_in', AD_RESULT_CONNECTIONS],
  ['ai.provider_key', AI_KEYS],
] as const;

export type OffboardingRefusal =
  | 'unknown_tenant'
  | 'out_of_order'
  | 'retention_hold'
  | 'not_export_admin'
  | 'export_not_ready'
  | 'checksum_mismatch'
  /** M12-05: a file of the export is missing or is not what the manifest says: the clinic could be left with nothing */
  | 'export_damaged'
  | 'waiting_period'
  | 'work_in_flight'
  | 'outside_failed'
  | 'files_unavailable'
  /** M12-06c: no secret store here, so nobody could say whether a secret of the clinic stays behind */
  | 'secrets_unavailable'
  /** M12-06c: the clinic is deleted already, and the store could not be cleared once more */
  | 'late_secrets_left'
  | 'export_incomplete'
  /** M12-04: a code was accepted that is not on the list of what the export does not hold */
  | 'not_exported_unknown'
  /** M12-07: "webhook removed by hand" was said of a connection it may not be said of (src/app/offboarding.ts) */
  | 'not_by_hand'
  /** M12-02a: a cancelled move is half done (both tenants marked): finish the cancel first */
  | 'move_cancelled'
  /** M12-02a: this clinic was moved, but its new tenant does not hold everything yet or was never opened */
  | 'move_unfinished'
  /** M12-02d: other work of the clinic (a write request) stayed open longer than two short waits: this step was not written */
  | 'waited_too_long';

export class OffboardingRefused extends Error {
  readonly code: OffboardingRefusal;
  /** outside_failed only: which outside step stopped (a fixed code) */
  readonly system: string | undefined;
  constructor(code: OffboardingRefusal, system?: string) {
    super(`offboarding refused: ${code}`);
    this.code = code;
    this.system = system;
    this.name = 'OffboardingRefused';
  }
}

export interface OffboardingActor {
  tenantId: string;
  /** the operator's handle, never a name or an e-mail address */
  operator: string;
  /** the support ticket of the verified request */
  ticket: string;
  clock?: Clock;
}

export interface OffboardingStatus {
  state: 'provisioning' | 'active' | 'suspended' | 'offboarding' | 'deleted';
  mode: 'normal' | 'maintenance';
  step: number | null;
  exportId: string | null;
  receiptSha256: string | null;
  waitUntil: Date | null;
  deletedAt: Date | null;
  /** M12-02a: the tenant that holds the clinic now; such a tenant can only be offboarded, from maintenance */
  movedTo: string | null;
}

export function checkActor(a: OffboardingActor): void {
  if (!isUuid(a.tenantId)) throw new OffboardingRefused('unknown_tenant');
  if (!CODE.test(a.operator) || !CODE.test(a.ticket))
    throw new Error('operator and ticket must be short codes (letters, digits, . _ : -)');
}

/** The tenant's lifecycle and offboarding columns, read as the provisioning role (its own row only); null when none. */
export async function offboardingStatus(db: Database, tenantId: string): Promise<OffboardingStatus | null> {
  if (!isUuid(tenantId)) return null;
  const r = await db.withProvisioner(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.tenant')
      .select([
        'state',
        'mode',
        'offboarding_step',
        'offboarding_export_id',
        'offboarding_receipt_sha256',
        'offboarding_wait_until',
        'deleted_at',
        'moved_to',
      ])
      .where('id', '=', tenantId)
      .executeTakeFirst(),
  );
  if (!r) return null;
  return {
    state: r.state,
    mode: r.mode,
    step: r.offboarding_step,
    exportId: r.offboarding_export_id,
    receiptSha256: r.offboarding_receipt_sha256,
    waitUntil: r.offboarding_wait_until,
    deletedAt: r.deleted_at,
    movedTo: r.moved_to,
  };
}

/** The status, refusing an unknown or deleted tenant (a deleted one answers like an unknown one). */
async function liveStatus(db: Database, tenantId: string): Promise<OffboardingStatus> {
  const s = await offboardingStatus(db, tenantId);
  if (!s || s.state === 'deleted' || s.state === 'provisioning')
    throw new OffboardingRefused('unknown_tenant');
  return s;
}

/**
 * M12-02a: a clinic that was moved loses its records only when they live somewhere else: this move's whole load finished in
 * the target and the target was opened since. Asked before step 1, the freeze and the deletion. The answer cannot go back
 * to "no" (moved-out.ts), so reading the target in its own transaction before the write is enough. A target sealed by a
 * cancel holds nothing of its own: it may go, once the cancel has freed the source.
 */
async function refuseMoveUnfinished(db: Database, tenantId: string): Promise<void> {
  const own = await moveMarkOf(db, tenantId);
  if (!own?.movedTo) return;
  const other = await moveMarkOf(db, own.movedTo);
  // a cancel stopped half way: both are marked, and offboarding one now could lose the clinic in both
  if (other?.movedTo === tenantId) throw new OffboardingRefused('move_cancelled');
  if (own.movedTargetChanges !== null && !moveFinished(own, tenantId, other))
    throw new OffboardingRefused('move_unfinished');
}

/** Whether the tenant has an open retention hold (read as the tenant; hold rows are never deleted). */
export async function hasOpenHold(db: Database, tenantId: string): Promise<boolean> {
  const r = await db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.retention_hold')
      .select('id')
      .where('released_at', 'is', null)
      .limit(1)
      .executeTakeFirst(),
  );
  return r !== undefined;
}

/** One offboarding event, as the provisioning role (insert only, no RETURNING: that role reads no tenant rows). */
export async function recordEvent(
  tx: TenantTx,
  e: {
    at: Date;
    step: number;
    action: string;
    operator: string | null;
    ticket: string | null;
    data?: object;
  },
): Promise<void> {
  await tx.db
    .insertInto('platform.tenant_offboarding_event')
    .values({
      at: e.at,
      step: e.step,
      action: e.action,
      operator: e.operator,
      ticket: e.ticket,
      data: JSON.stringify(e.data ?? {}),
    })
    .execute();
}

const touched = (r: { rows: unknown[] }) => r.rows.length === 1;

/** A write the database refused as an illegal transition (guard trigger or policy) is the same answer as ours. */
function asRefusal(e: unknown): never {
  if (e instanceof LifecycleLockBusy) throw new OffboardingRefused('waited_too_long');
  if ((e as { code?: unknown }).code === '23514' || (e as { code?: unknown }).code === '42501')
    throw new OffboardingRefused('out_of_order');
  throw e;
}

// ---- step 1 -----------------------------------------------------------------------------------------------------------

/** M12-02a: offboarding starts in normal mode; a tenant that was moved out cannot leave maintenance and starts there. */
const mayLeave = (s: OffboardingStatus): boolean =>
  (s.state === 'active' || s.state === 'suspended') && (s.mode === 'normal' || s.movedTo !== null);

/**
 * Step 1: the verified request. Active or suspended, normal mode (or moved out, in maintenance), no step yet, no open hold.
 * A repeat changes nothing.
 */
export async function requestOffboarding(
  db: Database,
  a: OffboardingActor,
): Promise<{ step: 1; repeated: boolean }> {
  checkActor(a);
  const clock = a.clock ?? systemClock;
  const s = await liveStatus(db, a.tenantId);
  if (s.step === 1) return { step: 1, repeated: true };
  if (s.step !== null || !mayLeave(s)) throw new OffboardingRefused('out_of_order');
  await refuseMoveUnfinished(db, a.tenantId);
  if (await hasOpenHold(db, a.tenantId)) throw new OffboardingRefused('retention_hold');
  const now = clock.now();
  await withSecondTry(() =>
    db.withProvisioner(a.tenantId, async (tx) => {
      await lifecycleLock(tx, a.tenantId, 'exclusive');
      const r = await sql`
        update platform.tenant
           set offboarding_step = 1, offboarding_ticket = ${a.ticket}, offboarding_requested_at = ${now}
         where id = ${a.tenantId} and offboarding_step is null and state in ('active', 'suspended')
           and (mode = 'normal' or moved_out_at is not null)
        returning id`.execute(tx.db);
      if (!touched(r)) throw new OffboardingRefused('out_of_order');
      await recordEvent(tx, {
        at: now,
        step: 1,
        action: 'offboarding.requested',
        operator: a.operator,
        ticket: a.ticket,
      });
    }),
  ).catch(asRefusal);
  return { step: 1, repeated: false };
}

// ---- step 2 -----------------------------------------------------------------------------------------------------------

/**
 * Step 2: the freeze. The state becomes offboarding (the API then answers 403 tenant_suspended to everyone but an admin
 * reading the export; the claim serves only the export kinds), then, as the tenant, every service client is disabled
 * and every session of a Membership that is not admin-tier is ended. A repeat at step 2 does the tenant part again.
 * The mode becomes normal too (M12-02a: a moved clinic is in maintenance, which would hold its step 3 export).
 */
export async function freezeTenant(
  db: Database,
  a: OffboardingActor,
): Promise<{ step: 2; serviceClientsDisabled: number; sessionsEnded: number }> {
  checkActor(a);
  const clock = a.clock ?? systemClock;
  const s = await liveStatus(db, a.tenantId);
  const now = clock.now();
  if (s.step === 1) {
    if (!mayLeave(s)) throw new OffboardingRefused('out_of_order');
    await refuseMoveUnfinished(db, a.tenantId);
    if (await hasOpenHold(db, a.tenantId)) throw new OffboardingRefused('retention_hold');
    await withSecondTry(() =>
      db.withProvisioner(a.tenantId, async (tx) => {
        await lifecycleLock(tx, a.tenantId, 'exclusive');
        const r = await sql`
          update platform.tenant
             set state = 'offboarding', offboarding_step = 2, state_changed_at = ${now},
                 suspended_at = null, decision_due_on = null, mode = 'normal', maintenance_since = null
           where id = ${a.tenantId} and offboarding_step = 1 and state in ('active', 'suspended')
             and (mode = 'normal' or moved_out_at is not null)
          returning id`.execute(tx.db);
        if (!touched(r)) throw new OffboardingRefused('out_of_order');
      }),
    ).catch(asRefusal);
  } else if (!(s.step === 2 && s.state === 'offboarding')) {
    throw new OffboardingRefused('out_of_order');
  }
  const catalogue = platformPermissions();
  const counts = await db.withTenant(a.tenantId, async (tx) => {
    const clients = await tx.db
      .updateTable('iam.service_client')
      .set((eb) => ({ status: 'disabled', disabled_at: now, row_version: eb('row_version', '+', 1) }))
      .where('status', '=', 'active')
      .executeTakeFirst();
    const admins = new Set<string>();
    for (const p of ADMIN_TIER_PERMISSIONS)
      for (const id of await tenantWideHolders(tx, clock, catalogue, p)) admins.add(id);
    let q = tx.db
      .updateTable('iam.session')
      .set({ ended_at: now, end_reason: 'revoked' })
      .where('ended_at', 'is', null);
    if (admins.size > 0) q = q.where('membership_id', 'not in', [...admins]);
    const sessions = await q.executeTakeFirst();
    return {
      serviceClientsDisabled: Number(clients.numUpdatedRows),
      sessionsEnded: Number(sessions.numUpdatedRows),
    };
  });
  await db.withProvisioner(a.tenantId, (tx) =>
    recordEvent(tx, {
      at: now,
      step: 2,
      action: 'offboarding.frozen',
      operator: a.operator,
      ticket: a.ticket,
      data: { service_clients_disabled: counts.serviceClientsDisabled, sessions_ended: counts.sessionsEnded },
    }),
  );
  return { step: 2, ...counts };
}

// ---- step 3 -----------------------------------------------------------------------------------------------------------

/**
 * Step 3: the export, for the tenant admin the operator names (an active staff Membership holding every
 * EXPORT_PERMISSIONS entry tenant-wide: the delivery fence re-checks that person). The export runs on the worker (its
 * kinds run while offboarding); the admin downloads it through the API. A repeat at step 3 queues a new export only when
 * the recorded one failed, or (M12-05) when it is done and a file of it is missing or changed. For such a damaged one it runs at step 4
 * too, also after the wait: back to step 3 with the receipt and the wait cleared, so the clinic confirms the new export and the whole wait
 * starts again. Never while the confirmed export is whole, and never once the deletion began.
 */
export async function exportForOffboarding(
  db: Database,
  a: OffboardingActor & {
    adminMembershipId: string;
    registry: WorkRegistry;
    /** the whole catalogue (the export needs a permission of the conversation module) */
    permissions: PermissionCatalogue;
    /** the one files helper: needed to see that a finished export is damaged and must be made again */
    files?: Files | undefined;
  },
): Promise<{ step: 3; exportId: string; repeated: boolean }> {
  checkActor(a);
  if (!isUuid(a.adminMembershipId)) throw new OffboardingRefused('not_export_admin');
  const clock = a.clock ?? systemClock;
  const s = await liveStatus(db, a.tenantId);
  if (s.state !== 'offboarding' || !(s.step === 2 || s.step === 3 || s.step === 4))
    throw new OffboardingRefused('out_of_order');
  // step 4: only in place of a damaged export, and nobody can say that it is without the files. One whose row is gone, or is not
  // `done` any more, is not whole either: the deletion would refuse it for good
  if (s.step === 4 && !a.files) throw new OffboardingRefused('files_unavailable');
  const correlationId = uuidv7();
  const retire = (id: string, code: 'export_damaged' | 'not_recorded') =>
    db.withTenant(a.tenantId, (tx) =>
      retireExport(tx, { clock, registry: () => a.registry }, id, correlationId, code),
    );
  // a run that stopped right after its step was recorded left the damaged export to be downloaded: it ends now
  for (const id of await replacedExports(db, a.tenantId))
    if (id !== s.exportId) await retire(id, 'export_damaged');
  let damagedId: string | undefined;
  if (s.step !== 2 && s.exportId) {
    const id = s.exportId;
    const prior = await db.withTenant(a.tenantId, (tx) => readExport(tx, id));
    const damaged =
      prior?.state === 'done' &&
      a.files !== undefined &&
      !(prior.manifest && (await exportIsWhole(a.files, a.tenantId, id, prior.manifest)));
    if (prior && prior.state !== 'failed' && !damaged) {
      if (s.step === 4) throw new OffboardingRefused('out_of_order');
      return { step: 3, exportId: id, repeated: true };
    }
    if (damaged) damagedId = id;
  }
  const exportId = await db.withTenant(a.tenantId, async (tx) => {
    if (
      !(await mayReceiveExport(tx, { membershipId: a.adminMembershipId, permissions: a.permissions, clock }))
    )
      throw new OffboardingRefused('not_export_admin');
    const { id } = await requestExport(
      tx,
      { registry: a.registry, clock },
      { membershipId: a.adminMembershipId, correlationId },
    );
    return id;
  });
  const now = clock.now();
  await withSecondTry(() =>
    db.withProvisioner(a.tenantId, async (tx) => {
      await lifecycleLock(tx, a.tenantId, 'exclusive');
      const r = await sql`
        update platform.tenant
           set offboarding_step = 3, offboarding_export_id = ${exportId},
               offboarding_receipt_sha256 = null, offboarding_wait_until = null
         where id = ${a.tenantId} and state = 'offboarding' and offboarding_step = ${s.step}
           and offboarding_export_id is not distinct from ${s.exportId}
        returning id`.execute(tx.db);
      if (!touched(r)) throw new OffboardingRefused('out_of_order');
      await recordEvent(tx, {
        at: now,
        step: 3,
        action: 'offboarding.export_queued',
        operator: a.operator,
        ticket: a.ticket,
        data: {
          export_id: exportId,
          admin_membership_id: a.adminMembershipId,
          ...(damagedId ? { replaces_damaged: damagedId } : {}),
          ...(s.step === 4 ? { receipt_cleared: true } : {}),
        },
      });
    }),
  ).catch(async (e: unknown) => {
    // a lost race, or a schema before 80 at step 4: the export just queued belongs to no step, so it ends here. When that fails
    // too, the first error is the one to show
    await retire(exportId, 'not_recorded').catch(() => undefined);
    return asRefusal(e);
  });
  // only now: until the line above the damaged export was the one this offboarding stands on
  if (damagedId) await retire(damagedId, 'export_damaged');
  return { step: 3, exportId, repeated: false };
}

/** The exports another one took the place of (recorded by the step), of this very offboarding and earlier ones, not ended yet. */
async function replacedExports(db: Database, tenantId: string): Promise<string[]> {
  return db.withTenant(tenantId, async (tx) => {
    const rows = await tx.db
      .selectFrom('platform.tenant_export')
      .select('id')
      .where('state', '=', 'done')
      .where(
        sql<string>`id::text`,
        'in',
        tx.db
          .selectFrom('platform.tenant_offboarding_event')
          .select(sql<string>`data ->> 'replaces_damaged'`.as('id'))
          .where('action', '=', 'offboarding.export_queued'),
      )
      .execute();
    return rows.map((r) => r.id);
  });
}

// ---- step 4 -----------------------------------------------------------------------------------------------------------

/**
 * Step 4: the admin confirmed receiving the export; `sha256` is the checksum of the manifest they downloaded (entered by
 * the operator from the admin's message). It must equal the step 3 export's manifest digest; then the deletion waits
 * OFFBOARDING_WAIT_DAYS. A mismatch is recorded and refused, nothing else changes. The checksum only says that the clinic has
 * the manifest; so every file it lists is read back here as well (`export_damaged`: nothing changes, take a new export).
 */
export async function confirmReceipt(
  db: Database,
  a: OffboardingActor & { sha256: string; files: Files | undefined },
): Promise<{ step: 4; waitUntil: Date; repeated: boolean }> {
  checkActor(a);
  const clock = a.clock ?? systemClock;
  const given = a.sha256.trim().toLowerCase();
  if (!SHA256.test(given)) throw new OffboardingRefused('checksum_mismatch');
  const s = await liveStatus(db, a.tenantId);
  if (s.state !== 'offboarding') throw new OffboardingRefused('out_of_order');
  if (s.step === 4 && s.waitUntil) return { step: 4, waitUntil: s.waitUntil, repeated: true };
  if (s.step !== 3 || !s.exportId) throw new OffboardingRefused('out_of_order');
  const exportId = s.exportId;
  const record = await db.withTenant(a.tenantId, (tx) => readExport(tx, exportId));
  if (record?.state !== 'done' || !record.manifest) throw new OffboardingRefused('export_not_ready');
  const now = clock.now();
  if (manifestDigest(record.manifest as ExportManifest) !== given) {
    await db.withProvisioner(a.tenantId, (tx) =>
      recordEvent(tx, {
        at: now,
        step: 4,
        action: 'offboarding.receipt_mismatch',
        operator: a.operator,
        ticket: a.ticket,
        data: { export_id: exportId },
      }),
    );
    throw new OffboardingRefused('checksum_mismatch');
  }
  if (!a.files) throw new OffboardingRefused('files_unavailable');
  if (!(await exportIsWhole(a.files, a.tenantId, exportId, record.manifest)))
    throw new OffboardingRefused('export_damaged');
  const waitUntil = new Date(now.getTime() + OFFBOARDING_WAIT_DAYS * DAY_MS);
  await withSecondTry(() =>
    db.withProvisioner(a.tenantId, async (tx) => {
      await lifecycleLock(tx, a.tenantId, 'exclusive');
      const r = await sql`
        update platform.tenant
           set offboarding_step = 4, offboarding_receipt_sha256 = ${given}, offboarding_wait_until = ${waitUntil}
         where id = ${a.tenantId} and state = 'offboarding' and offboarding_step = 3
           and offboarding_export_id = ${exportId}
        returning id`.execute(tx.db);
      if (!touched(r)) throw new OffboardingRefused('out_of_order');
      await recordEvent(tx, {
        at: now,
        step: 4,
        action: 'offboarding.receipt_confirmed',
        operator: a.operator,
        ticket: a.ticket,
        data: { export_id: exportId, wait_until: waitUntil.toISOString().slice(0, 10) },
      });
    }),
  ).catch(asRefusal);
  return { step: 4, waitUntil, repeated: false };
}

// ---- step 5 -----------------------------------------------------------------------------------------------------------

/**
 * One outside system the deletion reaches before the rows go (PADR-031 Stage 07): WhatsApp connections (provider webhook
 * and secret removed, the number released, never deleted), Meta Pages (the platform's app unsubscribed, token deleted),
 * Unite (credentials deleted, so polling stops), and last the setups that never finished (M12-07). The composition root
 * builds them (src/app/offboarding.ts). `run` answers how many it removed; it must be safe to run again (what it removed is no longer listed).
 */
export interface OutsideSystemStep {
  system: string;
  run(tenantId: string): Promise<number>;
}

export interface DeletionDeps {
  /**
   * M11-18, M12-04: the codes of what the confirmed export does not hold (notInConfirmedExport) and the clinic agreed to
   * lose, each by name. One left out is refused (export_incomplete), unless an earlier run of this deletion recorded it; one
   * that is not on the list is refused too (not_exported_unknown). So a category added later is never accepted by habit.
   */
  acceptNotExported?: readonly string[];
  /** the one files helper; absent = refused (files_unavailable): nobody could say whether files stay behind */
  files?: Files | undefined;
  outside: readonly OutsideSystemStep[];
  /** M12-06c: what the store still holds for the tenant goes at the end; absent = refused (secrets_unavailable) */
  secrets?: Pick<SecretStore, 'removeAllOf'> | undefined;
  /** tests only: throw after this many tables were emptied (a crash half way through) */
  faultAfterTables?: number;
}

export interface DeletionReport {
  step: 5;
  alreadyDeleted: boolean;
  outside: Record<string, number>;
  files: number;
  tables: number;
  rows: number;
  /** M12-06c: secrets the store still held for the tenant although no row named them (a count, never a reference) */
  secretsWithoutRow: number;
  /** people recorded at the start who belonged to this tenant; their unused sign-ins are removed next (unused-identities.ts) */
  identitiesPending: number;
}

/**
 * Every table holding tenant rows that the deletion empties, children before parents (from the foreign keys in
 * pg_catalog). A self-reference is emptied in one statement. Kept tables are left out; a table that refers to a kept one
 * is fine (the kept rows stay). Throws on a cycle of foreign keys (no order exists: a migration must break it).
 */
export async function deletionOrder(tx: { db: TenantTx['db'] }): Promise<string[]> {
  const tables = await sql<{
    name: string;
    forced: boolean;
    deletable: boolean;
    loose: number;
    standard: number;
  }>`
    select n.nspname || '.' || c.relname as name, (c.relrowsecurity and c.relforcerowsecurity) as forced,
           has_table_privilege(c.oid, 'DELETE') as deletable,
           -- the permissive policies that can show this role rows to delete: only the standard one may exist
           (select count(*)::int from pg_policy p
             where p.polrelid = c.oid and p.polpermissive and p.polcmd in ('*', 'd')
               and (0 = any (p.polroles) or (select r.oid from pg_roles r where r.rolname = current_user) = any (p.polroles))
               and not (p.polname = 'tenant_isolation'
                        and pg_get_expr(p.polqual, p.polrelid) = '(tenant_id = platform.current_tenant_id())')) as loose,
           (select count(*)::int from pg_policy p
             where p.polrelid = c.oid and p.polpermissive and p.polname = 'tenant_isolation'
               and pg_get_expr(p.polqual, p.polrelid) = '(tenant_id = platform.current_tenant_id())') as standard
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p')
       and n.nspname not in ('pg_catalog', 'information_schema', 'graphile_migrate', 'pg_toast', 'public')
       and exists (select 1 from pg_attribute a
                    where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
     order by 1`.execute(tx.db);
  // each table is emptied with a DELETE that only row level security limits to this tenant: a table without forced row
  // security would lose every tenant's rows, so the deletion stops before touching anything (the catalog check forbids
  // such a table too; this is the second guard)
  if (tables.rows.some((r) => !r.forced))
    throw new Error('offboarding: a table with tenant_id has no forced row level security');
  const purged = tables.rows.filter((r) => !KEPT_TABLES.includes(r.name));
  // the same for a policy wider than the tenant's own rows, and a table the role cannot empty (stopped now, not half way)
  if (purged.some((r) => r.loose > 0 || r.standard !== 1))
    throw new Error('offboarding: a tenant table has a policy other than the standard one');
  if (purged.some((r) => !r.deletable))
    throw new Error('offboarding: the deletion role cannot delete from a tenant table');
  const names = purged.map((r) => r.name);
  const set = new Set(names);
  const edges = await sql<{ child: string; parent: string }>`
    select cn.nspname || '.' || cc.relname as child, pn.nspname || '.' || pc.relname as parent
      from pg_constraint k
      join pg_class cc on cc.oid = k.conrelid join pg_namespace cn on cn.oid = cc.relnamespace
      join pg_class pc on pc.oid = k.confrelid join pg_namespace pn on pn.oid = pc.relnamespace
     where k.contype = 'f' and k.conrelid <> k.confrelid`.execute(tx.db);
  // parent -> children still to be deleted before it
  const waitingOn = new Map<string, Set<string>>(names.map((n) => [n, new Set<string>()]));
  for (const e of edges.rows)
    if (set.has(e.child) && set.has(e.parent)) waitingOn.get(e.parent)?.add(e.child);
  const order: string[] = [];
  const done = new Set<string>();
  while (order.length < names.length) {
    const ready = names.filter(
      (n) => !done.has(n) && [...(waitingOn.get(n) ?? [])].every((c) => done.has(c)),
    );
    if (ready.length === 0)
      throw new Error('offboarding: the foreign keys between tenant tables form a cycle');
    for (const n of ready) {
      done.add(n);
      order.push(n);
    }
  }
  return order;
}

const ident = (qualified: string) => {
  const [schema, table] = qualified.split('.');
  return sql.table(`${schema}.${table}`);
};

/**
 * M12-07: records that an operator removed the webhook of one connection in the provider's own screen. Only while this
 * tenant's deletion is under way (step 5). Two records: the offboarding event, which outlives the tenant, and the audit
 * trail. Ids and codes only.
 */
export async function recordWebhookRemovedByHand(
  db: Database,
  a: OffboardingActor & { connectionId: string },
): Promise<void> {
  await refuseUnlessDeleting(db, a);
  await db.withProvisioner(a.tenantId, async (tx) => {
    await recordEvent(tx, {
      at: (a.clock ?? systemClock).now(),
      step: 5,
      action: 'offboarding.webhook_removed_by_hand',
      operator: a.operator,
      ticket: a.ticket,
      data: { connection_id: a.connectionId },
    });
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: 'offboarding.webhook_removed_by_hand',
      entityType: 'whatsapp_connection',
      entityId: a.connectionId,
      correlationId: uuidv7(),
      data: { operator: a.operator, ticket: a.ticket },
    });
  });
}

/** Refuses unless the operator and the ticket are given and the tenant's deletion (step 5) has begun and not finished. */
export async function refuseUnlessDeleting(db: Database, a: OffboardingActor): Promise<void> {
  checkActor(a);
  const { tenantId } = a;
  const s = await liveStatus(db, tenantId);
  if (s.state !== 'offboarding' || s.step !== 5) throw new OffboardingRefused('out_of_order');
  if (await hasOpenHold(db, tenantId)) throw new OffboardingRefused('retention_hold');
}

class RowsChanged extends Error {}

/** How many rows of the tenant a table of NAMES_A_SECRET holds; null when one of them still names a secret. */
async function rowsWithoutSecret(db: Database, tenantId: string, table: string): Promise<number | null> {
  const r = await db.withTenant(tenantId, (tx) =>
    sql<{ n: string; named: string }>`
      select count(*)::text as n, count(secret_ref)::text as named from ${ident(table)}`.execute(tx.db),
  );
  return r.rows[0]?.named === '0' ? Number(r.rows[0].n) : null;
}

/** The identities this tenant's people sign in with (staff Memberships and the sign-in index), read as the tenant. */
async function identityCandidates(db: Database, tenantId: string): Promise<string[]> {
  return db.withTenant(tenantId, async (tx) => {
    const r = await sql<{ id: string }>`
      select identity_id as id from iam.membership where kind = 'staff'
      union
      select identity_id from iam.identity_tenant where sign_in_tenant = ${tenantId}
      order by 1`.execute(tx.db);
    return r.rows.map((x) => x.id);
  });
}

/**
 * The format of the export this offboarding stands on: from the manifest of the step 3 export, or, once the deletion began
 * (it empties that table too), from its record. Unknown counts as the oldest format, so the operator is asked too much
 * rather than too little. Before step 3 there is no export yet: the one to come has today's format.
 */
async function confirmedExportFormat(db: Database, tenantId: string, s: OffboardingStatus): Promise<number> {
  if (s.step === 5) {
    const started = await db.withTenant(tenantId, (tx) =>
      tx.db
        .selectFrom('platform.tenant_offboarding_event')
        .select('data')
        .where('action', '=', 'offboarding.deletion_started')
        .executeTakeFirst(),
    );
    const recorded = (started?.data as { export_format?: unknown } | undefined)?.export_format;
    if (typeof recorded === 'number') return recorded;
  }
  const exportId = s.exportId;
  if (!exportId) return s.step === 5 ? 1 : EXPORT_FORMAT_VERSION;
  const record = await db.withTenant(tenantId, (tx) => readExport(tx, exportId));
  if (record && !record.manifest && s.step === 3) return EXPORT_FORMAT_VERSION; // still being written
  const format = (record?.manifest as ExportManifest | null | undefined)?.format_version;
  return typeof format === 'number' ? format : 1;
}

/**
 * What the export of this offboarding does not hold and the deletion removes for good (M12-03): judged by the export the
 * clinic confirmed, never by what this release exports. An export of an older format holds less.
 */
export async function notInConfirmedExport(
  db: Database,
  tenantId: string,
): Promise<readonly NotExportedCategory[]> {
  return notExportedIn(await confirmedExportFormat(db, tenantId, await liveStatus(db, tenantId)));
}

/** M12-04: what waited unprocessed at the export of this offboarding; from the record once the deletion began. Null: not known. */
export async function waitingAtConfirmedExport(
  db: Database,
  tenantId: string,
): Promise<WaitingMessages | null> {
  const { step, exportId } = await liveStatus(db, tenantId);
  if (step === 5) {
    const started = await db.withTenant(tenantId, (tx) =>
      tx.db
        .selectFrom('platform.tenant_offboarding_event')
        .select('data')
        .where('action', '=', 'offboarding.deletion_started')
        .executeTakeFirst(),
    );
    return (started?.data as { waiting?: WaitingMessages | null } | undefined)?.waiting ?? null;
  }
  if (!exportId) return null;
  const record = await db.withTenant(tenantId, (tx) => readExport(tx, exportId));
  return record?.manifest?.waiting ?? null;
}

/** The codes earlier runs of this deletion recorded as accepted (deleted although the export does not carry them). */
async function acceptedBefore(db: Database, tenantId: string): Promise<Set<string>> {
  const rows = await db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.tenant_offboarding_event')
      .select('data')
      .where('action', 'in', ['offboarding.deletion_started', 'offboarding.not_exported_accepted'])
      .execute(),
  );
  const out = new Set<string>();
  for (const r of rows) {
    const codes = (r.data as { accepted_not_exported?: unknown }).accepted_not_exported;
    if (Array.isArray(codes)) for (const c of codes) if (typeof c === 'string') out.add(c);
  }
  return out;
}

/** The candidates recorded when the deletion started (a resumed run reads them back: the Memberships may be gone). */
async function recordedCandidates(db: Database, tenantId: string): Promise<string[]> {
  return db.withTenant(tenantId, async (tx) => {
    const rows = await tx.db
      .selectFrom('platform.tenant_offboarding_event')
      .select('data')
      .where('action', '=', 'offboarding.deletion_started')
      .execute();
    const out = new Set<string>();
    for (const r of rows) {
      const ids = (r.data as { identities?: unknown }).identities;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string' && isUuid(id)) out.add(id);
    }
    return [...out].sort();
  });
}

/**
 * The recorded people of this tenant who have no sign-in link to any other tenant: the identities unused-identities.ts will
 * remove at most. A person who also belongs to another tenant keeps their identity and is not counted. Ids only.
 */
async function identitiesLeftWithoutTenant(db: Database, tenantId: string): Promise<string[]> {
  const candidates = await recordedCandidates(db, tenantId);
  if (candidates.length === 0) return [];
  const linked = await db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('iam.identity_tenant')
      .select('identity_id')
      .where('identity_id', 'in', candidates)
      .where('sign_in_tenant', '<>', tenantId)
      .execute(),
  );
  const elsewhere = new Set(linked.map((r) => r.identity_id));
  return candidates.filter((id) => !elsewhere.has(id));
}

/**
 * Step 5: the deletion. Refused before the wait ends, while a hold is open, before step 4, while a work item of the
 * tenant is still leased, or without the operator's acceptance of what the export does not carry (recorded with the
 * start, so a resumed run does not ask again). Resumable and idempotent: a run that stopped anywhere is simply run again and reaches the same
 * end; a run on a tenant already deleted only clears the secret store once more. Order: (1) outside systems, (2) the tenant's files, (3) every
 * tenant table children first, one per transaction, as crm_deleter, (4) identity rows: counted, removed after the tombstone (unused-identities.ts),
 * (5) what the secret store still holds for the tenant, caches (no shared cache store today: nothing to clear), (6) the tombstone.
 */
export async function deleteTenant(
  db: Database,
  a: OffboardingActor & DeletionDeps,
): Promise<DeletionReport> {
  checkActor(a);
  const clock = a.clock ?? systemClock;
  const report: DeletionReport = {
    step: 5,
    alreadyDeleted: false,
    outside: {},
    files: 0,
    tables: 0,
    rows: 0,
    secretsWithoutRow: 0,
    identitiesPending: 0,
  };
  const s = await offboardingStatus(db, a.tenantId);
  if (!s || s.state === 'provisioning') throw new OffboardingRefused('unknown_tenant');
  const { secrets } = a;
  const event = (action: string, data: object) =>
    db.withProvisioner(a.tenantId, (tx) =>
      recordEvent(tx, { at: clock.now(), step: 5, action, operator: a.operator, ticket: a.ticket, data }),
    );
  const outsideFailed = async (system: string): Promise<never> => {
    await event('offboarding.outside_failed', { system });
    throw new OffboardingRefused('outside_failed', system);
  };
  // M12-06c: a request that died between the store and its own clean-up left a secret that no row names. The error is not passed
  // on: a store's own message could name a reference.
  const clearStore = (store: Pick<SecretStore, 'removeAllOf'>): Promise<number | null> =>
    store.removeAllOf(a.tenantId).catch(() => null);
  if (s.state === 'deleted') {
    // a write that reached the store after the last call of the deletion: running it again removes that too
    if (!secrets) throw new OffboardingRefused('secrets_unavailable');
    const late = await clearStore(secrets);
    if (late === null) {
      // the same record as below, but another refusal: here the deletion is finished, and the operator must read that
      await event('offboarding.outside_failed', { system: SECRET_STORE });
      throw new OffboardingRefused('late_secrets_left', SECRET_STORE);
    }
    if (late > 0) await event('offboarding.secrets_removed', { secrets: late });
    return { ...report, alreadyDeleted: true, secretsWithoutRow: late };
  }
  if (s.state !== 'offboarding' || !(s.step === 4 || s.step === 5) || !s.waitUntil)
    throw new OffboardingRefused('out_of_order');
  await refuseMoveUnfinished(db, a.tenantId);
  const now = clock.now();
  if (now.getTime() < s.waitUntil.getTime()) throw new OffboardingRefused('waiting_period');
  if (await hasOpenHold(db, a.tenantId)) throw new OffboardingRefused('retention_hold');
  const leased = await db.withTenant(a.tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select('id')
      .where('state', '=', 'claimed')
      .where('lease_until', '>', now)
      .limit(1)
      .executeTakeFirst(),
  );
  if (leased) throw new OffboardingRefused('work_in_flight');
  // files are removed through the files helper only. Without it they could stay behind, and no row need say so: an export
  // row can be gone while its files, or a half written one, are still there (M12-07)
  const files = a.files;
  if (!files) throw new OffboardingRefused('files_unavailable');
  if (!secrets) throw new OffboardingRefused('secrets_unavailable');
  // the table order first: it refuses (before anything is touched) when a tenant table lacks forced row security, has a
  // wider policy, or cannot be emptied by the deletion role
  const order = await db.withDeleter(a.tenantId, (tx) => deletionOrder(tx));

  // M11-18: the export does not hold everything this deletes. The operator says so by a separate flag. A resumed deletion
  // goes on without it only when everything missing today is in what was recorded: a category added since is asked again
  // and it is the confirmed export that counts: one of an older format holds less than today's (M12-03)
  const exportFormat = await confirmedExportFormat(db, a.tenantId, s);
  const missing = notExportedIn(exportFormat).map((c) => c.code);
  const before = s.step === 5 ? await acceptedBefore(db, a.tenantId) : new Set<string>();
  const accepted = missing.every((c) => before.has(c));
  const named = a.acceptNotExported ?? [];
  if (named.some((c) => !missing.includes(c))) throw new OffboardingRefused('not_exported_unknown');
  if (!missing.every((c) => before.has(c) || named.includes(c)))
    throw new OffboardingRefused('export_incomplete');

  // (0) the start, once: step 5 and the identities to look at later, recorded before anything is removed
  if (s.step === 4) {
    // the receipt still matches the export the admin took out (nothing changed the record since step 4)
    const exported = s.exportId
      ? await db.withTenant(a.tenantId, (tx) => readExport(tx, s.exportId as string))
      : undefined;
    if (!exported?.manifest || manifestDigest(exported.manifest as ExportManifest) !== s.receiptSha256)
      throw new OffboardingRefused('checksum_mismatch');
    // and its files are still there, byte for byte: after this the export is all the clinic has
    if (!(await exportIsWhole(files, a.tenantId, s.exportId as string, exported.manifest)))
      throw new OffboardingRefused('export_damaged');
    const waiting = exported.manifest.waiting ?? null;
    const identities = await identityCandidates(db, a.tenantId);
    await withSecondTry(() =>
      db.withProvisioner(a.tenantId, async (tx) => {
        await lifecycleLock(tx, a.tenantId, 'exclusive');
        // exactly what was checked above: step 4 can have begun again meanwhile, with another export and a new wait (M12-05)
        const r = await sql`
          update platform.tenant set offboarding_step = 5
           where id = ${a.tenantId} and state = 'offboarding' and offboarding_step = 4
             and offboarding_export_id = ${s.exportId} and offboarding_receipt_sha256 = ${s.receiptSha256}
             and offboarding_wait_until <= ${now}
          returning id`.execute(tx.db);
        if (!touched(r)) throw new OffboardingRefused('out_of_order');
        await recordEvent(tx, {
          at: now,
          step: 5,
          action: 'offboarding.deletion_started',
          operator: a.operator,
          ticket: a.ticket,
          data: {
            identities,
            accepted_not_exported: missing,
            export_format: exportFormat,
            waiting,
          },
        });
      }),
    ).catch(asRefusal);
  }
  if (s.step === 5 && !accepted)
    await event('offboarding.not_exported_accepted', { accepted_not_exported: missing });

  // queued work goes first, so nothing runs against a connection, file or row while it is being removed
  await db.withDeleter(a.tenantId, (tx) => sql`delete from platform.work_item`.execute(tx.db));

  // (1) outside systems, while their ids are still in the rows
  for (const o of a.outside) {
    try {
      report.outside[o.system] = await o.run(a.tenantId);
    } catch {
      return outsideFailed(o.system);
    }
  }
  await event('offboarding.outside_done', report.outside);

  // (2) the tenant's files (exports and anything else under the tenant's root)
  report.files = await files.deleteAll(a.tenantId);
  await event('offboarding.files_deleted', { files: report.files });

  // (3) every tenant table, children first, one table per transaction (a crash leaves whole tables done)
  for (const table of order) {
    if (a.faultAfterTables !== undefined && report.tables >= a.faultAfterTables)
      throw new Error('offboarding: injected fault');
    const secretStep = NAMES_A_SECRET.get(table);
    const expected = secretStep ? await rowsWithoutSecret(db, a.tenantId, table) : undefined;
    if (secretStep && expected === null) return outsideFailed(secretStep);
    // the deletion role may not read these tables, so the check is one transaction earlier; a row that came in between
    // makes the count differ, and the delete is rolled back
    const gone = await db
      .withDeleter(a.tenantId, async (tx) => {
        const r = await sql`delete from ${ident(table)}`.execute(tx.db);
        const n = Number(r.numAffectedRows ?? 0n);
        if (secretStep && n !== expected) throw new RowsChanged();
        return n;
      })
      .catch((e: unknown) => {
        if (e instanceof RowsChanged) return null;
        throw e;
      });
    if (gone === null) return outsideFailed(secretStep as string);
    report.rows += gone;
    report.tables++;
  }
  await event('offboarding.tables_deleted', { tables: report.tables, rows: report.rows });

  // (4) identity rows: NOT deleted here. They are shared by every tenant; the ones nothing else uses are removed once this
  // tenant is a tombstone (unused-identities.ts, M12-09), which the database asks for. Until then sign-in to it is refused.
  report.identitiesPending = (await identitiesLeftWithoutTenant(db, a.tenantId)).length;
  await event('offboarding.identities_pending', { pending: report.identitiesPending });

  // a setup request or a connection that came in after its table was emptied: a new run removes it, with its secret
  // a table the database does not have yet (an older schema during a rolling deployment) holds nothing
  for (const [table, system] of WRITTEN_LATE)
    if (order.includes(table) && (await rowsWithoutSecret(db, a.tenantId, table)) !== 0)
      return outsideFailed(system);

  // everything the store still holds for the tenant. Only here, when no row names a secret any more: a half-made connection found
  // above needs its keys to be removed at its provider
  report.secretsWithoutRow = (await clearStore(secrets)) ?? (await outsideFailed(SECRET_STORE));
  await event('offboarding.secrets_removed', { secrets: report.secretsWithoutRow });

  // (5) caches: no shared cache store exists (src/platform/cache is the key helper only)
  // (6) the tombstone: state deleted, the id never used again, every request 404 / unknown
  await withSecondTry(() =>
    db.withProvisioner(a.tenantId, async (tx) => {
      await lifecycleLock(tx, a.tenantId, 'exclusive');
      const at = clock.now();
      const r = await sql`
        update platform.tenant set state = 'deleted', deleted_at = ${at}, state_changed_at = ${at}
         where id = ${a.tenantId} and state = 'offboarding' and offboarding_step = 5
        returning id`.execute(tx.db);
      if (!touched(r)) throw new OffboardingRefused('out_of_order');
      await recordEvent(tx, {
        at,
        step: 5,
        action: 'offboarding.deleted',
        operator: a.operator,
        ticket: a.ticket,
        data: { tables: report.tables, files: report.files, caches: 'none' },
      });
    }),
  ).catch(asRefusal);
  return report;
}
