// M11-16: what clears the standing bar. Plain node.
import { afterEach, describe, expect, it } from 'vitest';
import {
  isChange,
  maintenanceRecheckSeconds,
  noteAccepted,
  noteRefusal,
  standingOf,
  standingStore,
} from './standing';

afterEach(() => standingStore.set({}));

describe('the standing bar goes only when a change is accepted after a refusal', () => {
  it('a standing from a refusal goes when a real change is accepted', () => {
    standingStore.set({});
    noteRefusal(503, 'tenant_maintenance', 60);
    expect(standingOf(standingStore.get())).toBe('maintenance');
    noteAccepted();
    expect(standingOf(standingStore.get())).toBeNull();
  });
  it('a standing the session read reported is not cleared by an accepted change', () => {
    standingStore.set({ tenantState: 'suspended' });
    noteAccepted();
    expect(standingOf(standingStore.get())).toBe('suspended');
  });
  it('only the part that came from a refusal goes', () => {
    standingStore.set({ tenantState: 'suspended' });
    noteRefusal(503, 'tenant_maintenance');
    noteAccepted();
    expect(standingStore.get()).toMatchObject({ tenantState: 'suspended' });
    expect(standingStore.get()?.tenantMode).toBeUndefined();
  });
  it('no second-factor call counts as a change', () => {
    for (const path of [
      '/v1/me/second-factor/verify',
      '/v1/me/second-factor/totp/enroll',
      '/v1/me/second-factor/totp/{id}',
    ])
      expect(isChange('POST', path), path).toBe(false);
  });
  it('the maintenance re-read waits for Retry-After, between 5 seconds and an hour', () => {
    standingStore.set({});
    noteRefusal(503, 'tenant_maintenance', 90);
    expect(maintenanceRecheckSeconds()).toBe(90);
    noteRefusal(503, 'tenant_maintenance', 99999);
    expect(maintenanceRecheckSeconds()).toBe(3600);
  });
});
