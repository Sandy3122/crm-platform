// The operator console's business ports (M17-07): the shared functions of tools/ops/create-tenant.ts (createBusiness) and
// tools/ops/create-sandbox.ts (createSandbox), with their refusals turned into the port's (src/platform/ops/business-ports.ts).
import type { Clock } from '../platform/clock/index.ts';
import type { Database } from '../platform/db/index.ts';
import type { IdentityKeys } from '../platform/identity/index.ts';
import type { InviteService } from '../platform/identity/invite.ts';
import {
  BusinessIncomplete,
  BusinessRefused,
  type OpsBusinessPorts,
} from '../platform/ops/business-ports.ts';
import { createBusiness, ProvisioningIncomplete, ProvisioningRefused } from './provision.ts';
import { createSandbox } from './sandbox.ts';

function mapped(e: unknown): unknown {
  if (e instanceof ProvisioningRefused) return new BusinessRefused(e.code);
  if (e instanceof ProvisioningIncomplete) return new BusinessIncomplete(e.tenantId, e.step, e.cause);
  return e;
}

export function opsBusinessPorts(deps: {
  db: Database;
  keys: IdentityKeys;
  clock: Clock;
  invites: InviteService;
}): OpsBusinessPorts {
  const { db, keys, clock, invites } = deps;
  return {
    invites,
    async create(i) {
      try {
        const out = await createBusiness(
          db,
          keys,
          {
            tenantId: i.businessId,
            name: i.name,
            countryCode: i.countryCode,
            locations: [i.locationName],
            timeZone: i.timeZone,
            currency: i.currency,
            planCode: i.planCode,
            adminEmail: i.adminEmail,
            by: i.by,
          },
          clock,
        );
        return { businessId: out.tenantId, adminMembershipId: out.adminMembershipId };
      } catch (e) {
        throw mapped(e);
      }
    },
    async createTest(i) {
      try {
        const out = await createSandbox(
          db,
          keys,
          {
            partner: i.partner,
            number: i.number,
            country: i.countryCode,
            adminEmail: i.adminEmail,
            by: i.by,
          },
          clock,
        );
        return { businessId: out.tenantId, made: out.made };
      } catch (e) {
        throw mapped(e);
      }
    },
  };
}
