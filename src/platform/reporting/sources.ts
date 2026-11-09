// Proof stubs for sources that have no module yet (Inquiry, Referrer, Invoice). Each command writes in the caller's
// tenant transaction and emits the business event reporting needs (PADR-052: "modules emit what rollups need from
// day one"). A write that changes nothing emits nothing and keeps its version, so a re-read of an unchanged Invoice
// dirties no rollup. The modules that later own these tables keep the event names and the read views.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Origin } from '../db/schema.ts';
import type { EventBus } from '../events/index.ts';
import { ProblemError } from '../http/problems.ts';

/** Events these commands (and the booking commands) emit, which rollup kinds may name as dirtying events. */
export const SOURCE_EVENTS = [
  'inquiry.created',
  'inquiry.linked',
  'inquiry.stage_changed',
  'inquiry.referrer_changed',
  'attendance.changed',
  'invoice.changed',
  'booking.created',
  'booking.rescheduled',
  'booking.rebooked',
  'booking.cancelled',
] as const;

/**
 * Events no rollup kind declares. A Booking's own status does not move a funnel step or an invoice month. A Referrer
 * change moves an Inquiry between referral keys: the Inquiry command marks the old keys (before) and the new keys
 * (after) itself with `Reporting.markDirtyFor`, in its own transaction, so the event is not needed for freshness.
 */
export const IGNORED_EVENTS = ['booking.created', 'booking.cancelled', 'inquiry.referrer_changed'] as const;

export interface SourceDeps {
  clock: Clock;
  bus?: EventBus;
  origin?: Origin;
  correlationId?: string;
}

async function emit(
  tx: TenantTx,
  d: SourceDeps,
  type: (typeof SOURCE_EVENTS)[number],
  entityType: string,
  entityId: string,
  version: number,
): Promise<void> {
  if (!d.bus) return;
  await d.bus.emit(tx, {
    type,
    origin: d.origin ?? 'user',
    entityType,
    entityId,
    entityVersion: version,
    correlationId: d.correlationId ?? entityId,
  });
}

export async function createReferrer(tx: TenantTx, d: SourceDeps, input: { name: string }): Promise<string> {
  const r = await tx.db
    .insertInto('platform.referrer')
    .values({ name: input.name, created_at: d.clock.now() })
    .returning('id')
    .executeTakeFirstOrThrow();
  return r.id;
}

export async function createInquiry(
  tx: TenantTx,
  d: SourceDeps,
  input: { locationId: string; referrerId?: string; patientKind: 'new' | 'existing'; createdAt?: Date },
): Promise<string> {
  const r = await tx.db
    .insertInto('platform.inquiry')
    .values({
      location_id: input.locationId,
      referrer_id: input.referrerId ?? null,
      patient_kind: input.patientKind,
      created_at: input.createdAt ?? d.clock.now(),
    })
    .returning(['id', 'version'])
    .executeTakeFirstOrThrow();
  await emit(tx, d, 'inquiry.created', 'inquiry', r.id, r.version);
  return r.id;
}

/** Link an Inquiry to a Booking Attendee (PADR-018: every link records its method). Linking twice is a no-op. */
export async function linkInquiry(
  tx: TenantTx,
  d: SourceDeps,
  input: {
    inquiryId: string;
    attendeeId: string;
    method: 'exact' | 'auto_matched' | 'staff_confirmed';
    linkedAt?: Date;
  },
): Promise<{ changed: boolean }> {
  const inquiry = await tx.db
    .selectFrom('platform.inquiry')
    .select('id')
    .where('id', '=', input.inquiryId)
    .forUpdate()
    .executeTakeFirst();
  if (!inquiry) throw new ProblemError('not_found');
  // one attendee, one Inquiry, across the old stub link table and the module's (read through the published view): never link it in both
  const taken =
    await sql`select 1 from platform.rv_inquiry_attendee where booking_attendee_id = ${input.attendeeId}`.execute(
      tx.db,
    );
  if (taken.rows.length > 0) return { changed: false };
  const ins = await sql<{ id: string }>`
    insert into platform.inquiry_link (inquiry_id, booking_attendee_id, method, linked_at)
    values (${input.inquiryId}, ${input.attendeeId}, ${input.method}, ${input.linkedAt ?? d.clock.now()})
    on conflict (tenant_id, booking_attendee_id) do nothing
    returning id`.execute(tx.db);
  if (ins.rows.length === 0) return { changed: false };
  const v = await tx.db
    .updateTable('platform.inquiry')
    .set((eb) => ({ version: eb('version', '+', 1) }))
    .where('id', '=', input.inquiryId)
    .returning('version')
    .executeTakeFirstOrThrow();
  await emit(tx, d, 'inquiry.linked', 'inquiry', input.inquiryId, v.version);
  return { changed: true };
}

/**
 * Create or update an Invoice by its external reference (what a re-import does). Identical content changes
 * nothing: no new version and no event.
 */
export async function upsertInvoice(
  tx: TenantTx,
  d: SourceDeps,
  input: { externalRef: string; amountMinor: number; currency: string; issuedAt: Date; bookingId?: string },
): Promise<{ id: string; changed: boolean }> {
  const existing = await sql<{
    id: string;
    amount_minor: string;
    currency: string;
    issued_at: Date;
    booking_id: string | null;
  }>`select id, amount_minor, currency, issued_at, booking_id from platform.invoice
     where external_ref = ${input.externalRef} for update`.execute(tx.db);
  const row = existing.rows[0];
  if (!row) {
    const r = await tx.db
      .insertInto('platform.invoice')
      .values({
        external_ref: input.externalRef,
        amount_minor: input.amountMinor,
        currency: input.currency,
        issued_at: input.issuedAt,
        booking_id: input.bookingId ?? null,
      })
      .returning(['id', 'version'])
      .executeTakeFirstOrThrow();
    await emit(tx, d, 'invoice.changed', 'invoice', r.id, r.version);
    return { id: r.id, changed: true };
  }
  const same =
    Number(row.amount_minor) === input.amountMinor &&
    row.currency === input.currency &&
    new Date(row.issued_at).getTime() === input.issuedAt.getTime() &&
    row.booking_id === (input.bookingId ?? null);
  if (same) return { id: row.id, changed: false };
  const v = await tx.db
    .updateTable('platform.invoice')
    .set({
      amount_minor: input.amountMinor,
      currency: input.currency,
      issued_at: input.issuedAt,
      booking_id: input.bookingId ?? null,
    })
    .set((eb) => ({ version: eb('version', '+', 1) }))
    .where('id', '=', row.id)
    .returning('version')
    .executeTakeFirstOrThrow();
  await emit(tx, d, 'invoice.changed', 'invoice', row.id, v.version);
  return { id: row.id, changed: true };
}
