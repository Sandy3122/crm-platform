// M11-16: the first-run checklist's state rules, and which standing bar the shell draws. Plain node.
import { describe, expect, it } from 'vitest';
import { isChange, isSuspendedSessionCheck, standingFromRefusal, standingOf } from '../api/standing';
import { checklistView, doneCount, type Reads, stepsDone } from './first-run-rules';

const reads = (over: Partial<Reads> = {}): Reads => ({
  locations: 0,
  members: 1,
  connections: 0,
  inboxOpened: false,
  ...over,
});

describe('first-run checklist: which steps are done', () => {
  it('a new workspace has none done', () => {
    expect(stepsDone(reads())).toEqual({ location: false, staff: false, whatsapp: false, message: false });
    expect(doneCount(reads())).toBe(0);
  });
  it('staff is done only with a second person; the Location step only with a second Location', () => {
    expect(stepsDone(reads({ members: 2, locations: 2 }))).toMatchObject({ staff: true, location: true });
    expect(stepsDone(reads({ locations: 1 })).location).toBe(false);
    expect(stepsDone(reads({ members: 1 })).staff).toBe(false);
  });
  it('a read that did not answer leaves its step not done', () => {
    expect(stepsDone(reads({ locations: null, members: null, connections: null }))).toMatchObject({
      location: false,
      staff: false,
      whatsapp: false,
    });
  });
});

describe('first-run checklist: when it shows', () => {
  const base = { pending: false, admin: true, dismissed: false, reads: reads() };
  it('shows for an administrator with steps left', () => {
    expect(checklistView(base)).toBe('show');
  });
  it('waits while a read is pending, and wins over everything else', () => {
    expect(checklistView({ ...base, pending: true, admin: false })).toBe('loading');
  });
  it('is hidden for someone who is not an administrator', () => {
    expect(checklistView({ ...base, admin: false })).toBe('hidden');
  });
  it('is hidden once dismissed and once every step is done', () => {
    expect(checklistView({ ...base, dismissed: true })).toBe('hidden');
    const all = reads({ locations: 3, members: 2, connections: 1, inboxOpened: true });
    expect(checklistView({ ...base, reads: all })).toBe('hidden');
    expect(checklistView({ ...base, reads: { ...all, inboxOpened: false } })).toBe('show');
  });
});

describe('standing bar selection', () => {
  it('shows nothing for an active, normal workspace and for no session', () => {
    expect(standingOf(null)).toBeNull();
    expect(standingOf({})).toBeNull();
    expect(standingOf({ tenantState: 'active', tenantMode: 'normal' })).toBeNull();
  });
  it('suspended and maintenance each have their bar; suspended wins when both hold', () => {
    expect(standingOf({ tenantState: 'suspended' })).toBe('suspended');
    expect(standingOf({ tenantMode: 'maintenance' })).toBe('maintenance');
    expect(standingOf({ tenantState: 'suspended', tenantMode: 'maintenance' })).toBe('suspended');
  });
  it('only 403 tenant_suspended and 503 tenant_maintenance speak about the standing', () => {
    expect(standingFromRefusal(403, 'tenant_suspended')).toBe('suspended');
    expect(standingFromRefusal(503, 'tenant_maintenance')).toBe('maintenance');
    expect(standingFromRefusal(403, 'forbidden')).toBeNull();
    expect(standingFromRefusal(503, 'tenant_suspended')).toBeNull();
    expect(standingFromRefusal(401, 'tenant_suspended')).toBeNull();
  });
  it('a non-admin session read refused 403 tenant_suspended is "suspended", not signed out', () => {
    expect(isSuspendedSessionCheck({ status: 403, code: 'tenant_suspended' })).toBe(true);
    expect(isSuspendedSessionCheck({ status: 401, code: 'unauthenticated' })).toBe(false);
    expect(isSuspendedSessionCheck({ status: 403, code: 'ip_not_allowed' })).toBe(false);
    expect(isSuspendedSessionCheck(new Error('network'))).toBe(false);
    expect(isSuspendedSessionCheck(null)).toBe(false);
  });
  it('searches, previews and auth calls never count as an accepted change', () => {
    expect(isChange('POST', '/v1/search')).toBe(false);
    expect(isChange('POST', '/v1/inquiries/bulk/preview')).toBe(false);
    expect(isChange('POST', '/v1/auth/logout')).toBe(false);
    expect(isChange('GET', '/v1/contacts')).toBe(false);
    expect(isChange('POST', '/v1/locations')).toBe(true);
    expect(isChange('PATCH', '/v1/contacts/{id}')).toBe(true);
  });
});
