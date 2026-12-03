// Registry checks (S17-11, "registries with CI checks, not discipline"): each registry refuses an entry that
// leaves out what the decisions require. A check is trusted only after it has failed on purpose.
import { describe, expect, it } from 'vitest';
import { type ActionDef, AutomationRegistry, type TriggerDef } from '../src/platform/automation/registry.ts';
import {
  assertCanSwitch,
  assertFieldWritable,
  bookingSourceFor,
  showsRevenue,
} from '../src/platform/booking/source.ts';
import type { ProblemError } from '../src/platform/http/problems.ts';
import { type RollupKind, RollupRegistry } from '../src/platform/reporting/rollups.ts';

const trigger: TriggerDef = {
  name: 'booking.created',
  module: 'scheduling',
  eventType: 'booking.created',
  guards: ['consent_valid'],
  expiry: { dropAfterMs: 86_400_000 },
  idempotencyKey: 'run_step_anchor',
  entityType: 'booking',
  onLateEvent: 'start',
};
const action: ActionDef = {
  emits: [],
  noEmitReason: 'a test fixture publishes no business event',
  name: 'send_reminder',
  module: 'messaging',
  kind: 'send_message',
  guards: ['inside_send_window'],
  expiry: { dropAfterMs: 3_600_000 },
  idempotencyKey: 'run_step_anchor',
  writesVia: 'messaging',
  pool: 'a',
  workKind: 'messaging.send',
  permissions: ['tasks.manage'],
};

describe('trigger and action registry', () => {
  it('accepts a complete trigger and action', () => {
    const r = new AutomationRegistry().registerTrigger(trigger).registerAction(action);
    expect(r.triggers()).toHaveLength(1);
    expect(r.actions()).toHaveLength(1);
  });
  it.each([
    ['no guard', { ...trigger, guards: [] }],
    ['no expiry', { ...trigger, expiry: { dropAfterMs: 0 } }],
    ['no idempotency key', { ...trigger, idempotencyKey: undefined as never }],
    ['restore event', { ...trigger, eventType: 'restore.completed' }],
    ['import event', { ...trigger, eventType: 'import.row' }],
    ['parameter_change event', { ...trigger, eventType: 'parameter_change.applied' }],
    ['no late-event policy', { ...trigger, onLateEvent: undefined as never }],
    ['an unknown late-event policy', { ...trigger, onLateEvent: 'maybe' as never }],
    ['no entity type', { ...trigger, entityType: undefined as never }],
    ['a malformed entity type', { ...trigger, entityType: 'Booking!' }],
  ])('refuses a trigger with %s', (_n, bad) => {
    expect(() => new AutomationRegistry().registerTrigger(bad)).toThrow();
  });
  it.each([
    ['no guard', { ...action, guards: [] }],
    ['no expiry', { ...action, expiry: undefined as never }],
    ['an export action', { ...action, kind: 'export' as never }],
    ['an HTTP action', { ...action, kind: 'http_request' as never }],
    ['no owning module to write through', { ...action, writesVia: '' }],
    ['no permissions field', { ...action, permissions: undefined as never }],
    ['no permission and no reason', { ...action, permissions: [] }],
    ['no permission and a too-short reason', { ...action, permissions: [], noPermissionReason: 'none' }],
    ['a malformed permission name', { ...action, permissions: ['Tasks Manage'] }],
    ['no pool (A4 (g))', { ...action, pool: undefined as never }],
    ['an unknown pool', { ...action, pool: 'z' as never }],
    ['pool a and no work kind to hand to', { ...action, workKind: undefined }],
    ['pool a and a malformed work kind', { ...action, workKind: 'Send Now' }],
    ['pool b and a work kind', { ...action, pool: 'b' as const }],
    // M6-07, A4 (e): an action must name the events it can cause, because the publish-time cycle check derives a
    // workflow's events from the registry and not from what the definition declares (independent review: these
    // three refusals had no test).
    ['no emits field at all', { ...action, emits: undefined as never }],
    ['emits that is not a list', { ...action, emits: 'contact.updated' as never }],
    ['no emits and no reason', { ...action, emits: [], noEmitReason: undefined }],
    ['no emits and a too-short reason', { ...action, emits: [], noEmitReason: 'none' }],
    ['a malformed event type in emits', { ...action, emits: ['Contact Updated'] }],
    ['an event type with no module in emits', { ...action, emits: ['updated'] }],
  ])('refuses an action with %s', (_n, bad) => {
    expect(() => new AutomationRegistry().registerAction(bad)).toThrow();
  });
  it('accepts an action with no permission when it says why', () => {
    const r = new AutomationRegistry().registerAction({
      ...action,
      permissions: [],
      noPermissionReason: 'only reads a record the run already holds',
      emits: [],
      noEmitReason: 'a test fixture publishes no business event',
    });
    expect(r.actions()).toHaveLength(1);
  });
  it('refuses the same name twice', () => {
    expect(() => new AutomationRegistry().registerTrigger(trigger).registerTrigger(trigger)).toThrow(
      /already/,
    );
  });
});

describe('rollup-kind registry', () => {
  const kind: RollupKind = {
    name: 'inquiries.by_source',
    module: 'reporting',
    definitionVersion: 1,
    dirtyingEvents: ['inquiry.created', 'inquiry.stage_changed'],
    dimensions: ['source_category'],
    pool: 'd',
  };
  it('accepts a complete kind and maps events to the kinds they make dirty', () => {
    const r = new RollupRegistry().register(kind);
    expect(r.affectedBy('inquiry.created').map((k) => k.name)).toEqual(['inquiries.by_source']);
    expect(r.affectedBy('booking.created')).toEqual([]);
  });
  it.each([
    ['no dirtying events', { ...kind, dirtyingEvents: [] }],
    ['version 0', { ...kind, definitionVersion: 0 }],
    ['another pool', { ...kind, pool: 'a' as never }],
  ])('refuses a kind with %s', (_n, bad) => {
    expect(() => new RollupRegistry().register(bad)).toThrow();
  });
  it('an unknown kind is an error, not an empty answer', () => {
    expect(() => new RollupRegistry().get('nope')).toThrow(/unknown/);
  });
});

describe('booking system of record', () => {
  it('is Scheduling by default and external when one connection exists', () => {
    expect(bookingSourceFor([])).toEqual({ kind: 'scheduling' });
    expect(bookingSourceFor(['c1'])).toEqual({ kind: 'external', connectionId: 'c1' });
    expect(() => bookingSourceFor(['c1', 'c2'])).toThrow(/at most one/);
  });
  it('external-owned fields are 422 from Scheduling actions, and revenue shows only for external Locations', () => {
    const ext = bookingSourceFor(['c1']);
    try {
      assertFieldWritable(ext, true);
      expect.unreachable();
    } catch (e) {
      expect((e as ProblemError).code).toBe('field_owned_by_external_system');
    }
    expect(() => assertFieldWritable(ext, false)).not.toThrow();
    expect(() => assertFieldWritable(bookingSourceFor([]), true)).not.toThrow();
    expect(showsRevenue(ext)).toBe(true);
    expect(showsRevenue(bookingSourceFor([]))).toBe(false);
  });
  it('switching needs a cutover and no live bookings in the system being left', () => {
    const s = bookingSourceFor([]);
    const e = bookingSourceFor(['c1']);
    expect(() => assertCanSwitch(s, e, 3, true)).toThrow();
    expect(() => assertCanSwitch(s, e, 0, false)).toThrow();
    expect(() => assertCanSwitch(s, e, 0, true)).not.toThrow();
  });
});
