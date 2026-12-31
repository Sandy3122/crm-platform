// What the operator console's "New business" and "New test business" call (M17-07, PADR-102 point 9): the SAME functions the
// commands tools/ops/create-tenant.ts and tools/ops/create-sandbox.ts call. Those live in src/app (they need the whole
// application's permission catalogue and runtime), which src/platform never imports, so the application hands them in
// (src/app/ops-businesses.ts) and the ops routes only see this port.
import type { InviteService } from '../identity/invite.ts';

/** Who asked, as the shared functions store it in the new business's own audit log (short codes only). */
export interface OpsBy {
  /** the operator's id (a uuid is a short code) */
  operator: string;
  ticket: string;
  correlationId: string;
}

export interface NewBusinessRequest {
  /** chosen first, so the activity log's 'attempted' row names it before the business exists */
  businessId: string;
  name: string;
  countryCode: string;
  locationName: string;
  timeZone: string;
  currency: string;
  planCode: string;
  adminEmail: string;
  by: OpsBy;
}

export interface NewTestBusinessRequest {
  partner: string;
  number: number;
  countryCode: 'AE' | 'IN';
  adminEmail: string;
  by: OpsBy;
}

/** The shared function refused before anything was changed (`code` a short reason code, never a value). */
export class BusinessRefused extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`refused: ${code}`);
    this.code = code;
    this.name = 'BusinessRefused';
  }
}

/** The business exists but a later step failed; the command's `--resume` (or a repeat, for a test business) repairs it. */
export class BusinessIncomplete extends Error {
  readonly businessId: string;
  /** M15-S4: the step that failed, a fixed word (logged as `step`) */
  readonly step: string;
  constructor(businessId: string, step = 'finish', cause?: unknown) {
    super('the business was made but a later step failed', cause === undefined ? undefined : { cause });
    this.businessId = businessId;
    this.step = step;
    this.name = 'BusinessIncomplete';
  }
}

export interface OpsBusinessPorts {
  /** createBusiness (src/app/provision.ts), the function of tools/ops/create-tenant.ts */
  create(input: NewBusinessRequest): Promise<{ businessId: string; adminMembershipId: string }>;
  /** createSandbox (src/app/sandbox.ts), the function of tools/ops/create-sandbox.ts */
  createTest(input: NewTestBusinessRequest): Promise<{ businessId: string; made: boolean }>;
  /** the staff invite (PADR-039): the first admin's link, sent by our team (no inviting Membership) */
  invites: InviteService;
}
