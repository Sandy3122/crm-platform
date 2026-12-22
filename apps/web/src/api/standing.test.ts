// M11-16: what clears the standing bar. Plain node.
import { afterEach, describe, expect, it } from 'vitest';
import { sessionStore } from './session';
import { isChange, maintenanceRecheckSeconds, noteAccepted, noteRefusal, standingOf } from './standing';

const base = { tenantId: 't', expiresAt: '', csrfToken: 'c' };
afterEach(() => sessionStore.set(null));

describe('the standing bar goes only when a change is accepted after a refusal', () => {
  it('a standing from a refusal goes when a real change is accepted', () => {
    sessionStore.set(base);
    noteRefusal(503, 'tenant_maintenance', 60);
    expect(standingOf(sessionStore.get())).toBe('maintenance');
    noteAccepted();
    expect(standingOf(sessionStore.get())).toBeNull();
  });
  it('a standing the session read reported is not cleared by an accepted change', () => {
    sessionStore.set({ ...base, tenantState: 'suspended' });
    noteAccepted();
    expect(standingOf(sessionStore.get())).toBe('suspended');
  });
  it('only the part that came from a refusal goes', () => {
    sessionStore.set({ ...base, tenantState: 'suspended' });
    noteRefusal(503, 'tenant_maintenance');
    noteAccepted();
    expect(sessionStore.get()).toMatchObject({ tenantState: 'suspended' });
    expect(sessionStore.get()?.tenantMode).toBeUndefined();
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
    sessionStore.set(base);
    noteRefusal(503, 'tenant_maintenance', 90);
    expect(maintenanceRecheckSeconds()).toBe(90);
    noteRefusal(503, 'tenant_maintenance', 99999);
    expect(maintenanceRecheckSeconds()).toBe(3600);
  });
});
