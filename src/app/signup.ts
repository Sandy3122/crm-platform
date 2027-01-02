// Self-serve signup (M11-15; PADR-021: a new ENTRY POINT to the SAME provisioning command, PADR-060: the hosting country
// is shown first). The code half is the identity component's (src/platform/identity/signup.ts); this file adds the
// country rule, the daily cap setting and the provisioning: `provisionTenantForEmailAdmin`, exactly the operator's path
// (tenant provisioning -> active, plan 1, the country's locale pack, one Location named after the clinic, the admin by
// e-mail), with `by` = {operator: 'self_serve', ticket: <challenge id>} so the tenant carries `tenant.provisioned` and a
// half-made signup can be repaired with `create-tenant --resume` (resumeTenantForEmailAdmin).
// Personal data: the address and the clinic name travel in the request body only; the clinic name is stored nowhere
// before the code is right (it becomes the tenant's and the Location's name); log lines carry event codes and ids only.
import type { Clock } from '../platform/clock/index.ts';
import type { Config } from '../platform/config/index.ts';
import type { Database } from '../platform/db/index.ts';
import {
  type IdentityKeys,
  InvalidEmail,
  identityIdByEmail,
  normalizeEmail,
} from '../platform/identity/index.ts';
import {
  beginSignupCode,
  claimSignupCode,
  cleanClinicName,
  type SignupCap,
  type SignupService,
  type SignupVerify,
} from '../platform/identity/signup.ts';
import { findPack, packCountries } from '../platform/locale/index.ts';
import type { BoundLogger, MetricsRegistry } from '../platform/log/index.ts';
import type { Mailer } from '../platform/mail/index.ts';
import { provisionTenantForEmailAdmin } from './provision.ts';

export interface SignupSettings {
  countries: string[];
  dailyCap: number;
  hostingCountry: string;
  /** platform-wide signup code mails per rolling hour (review L2) */
  mailsPerHour: number;
}

// the constant lives with the platform settings (M17-20), which the operator console reads too
import { DEFAULT_SIGNUP_DAILY_CAP } from '../platform/settings/index.ts';

export { DEFAULT_SIGNUP_DAILY_CAP };
export const DEFAULT_HOSTING_COUNTRY = 'IN';
export const DEFAULT_SIGNUP_MAILS_PER_HOUR = 200;

/**
 * The settings from configuration, checked: every offered country must have a locale pack (a tenant there is provisioned
 * with it), or the process refuses to start. Absent configuration: every pack country, a cap of 50, hosted in India.
 */
export function signupSettings(config: Pick<Config, 'signup'>): SignupSettings {
  const countries = config.signup?.countries ?? packCountries();
  for (const c of countries)
    if (!findPack(c))
      throw new Error(
        'CRM_SELF_SERVE_COUNTRIES lists a country without a locale pack: only pack countries can sign up',
      );
  return {
    countries: [...countries].sort(),
    dailyCap: config.signup?.dailyCap ?? DEFAULT_SIGNUP_DAILY_CAP,
    hostingCountry: config.signup?.hostingCountry ?? DEFAULT_HOSTING_COUNTRY,
    mailsPerHour: config.signup?.mailsPerHour ?? DEFAULT_SIGNUP_MAILS_PER_HOUR,
  };
}

const CAP_LOG_EVERY_MS = 3_600_000;

/**
 * M11-18: the operator's signal that a signup limit turned somebody away (real clinics may be locked out): an event code
 * with the limit that was reached (PADR-059). The counter counts every refusal; the log has at most one line per limit
 * per hour and process, so a flood of refused signups is not a flood of lines. Never an address, a clinic or a sender.
 */
export function signupCapAlert(
  log: BoundLogger,
  metrics: MetricsRegistry,
  clock: Clock,
): (cap: SignupCap) => void {
  const lastLogged = new Map<SignupCap, number>();
  const refused = metrics.counter('signup_cap_refused_total', ['kind']);
  return (cap) => {
    refused.inc({ kind: cap });
    const now = clock.now().getTime();
    const last = lastLogged.get(cap);
    if (last !== undefined && now - last < CAP_LOG_EVERY_MS) return;
    lastLogged.set(cap, now);
    log.error('signup.cap_reached', { reason_code: cap });
  };
}

export function createSignupService(deps: {
  db: Database;
  clock: Clock;
  mailer: Mailer;
  keys: IdentityKeys;
  settings: SignupSettings;
  /** the sender's error code only (mailErrorCode; never the address or the code) when the code mail could not be sent */
  onMailFailure?: (mailCode: string) => void;
  /** a signup limit refused a signup (signupCapAlert): which limit only */
  onCapReached?: (cap: SignupCap) => void;
  /** an event code and the tenant id only, when provisioning a claimed signup failed (repair: create-tenant --resume) */
  onProvisionFailure?: (tenantId: string, error: unknown) => void;
}): SignupService {
  const { db, clock, keys, settings } = deps;
  const offered = new Set(settings.countries);

  return {
    options: () => ({ countries: [...settings.countries], hostingCountry: settings.hostingCountry }),

    async start({ email: raw, clinicName, country, source }) {
      if (!offered.has(country)) return { status: 'not_offered' };
      const email = normalizeEmail(raw); // InvalidEmail: the route answers 400
      cleanClinicName(clinicName); // InvalidClinicName: the route answers 400 (checked, never stored)
      return beginSignupCode(
        {
          db,
          clock,
          mailer: deps.mailer,
          keys,
          ...(deps.onMailFailure ? { onMailFailure: deps.onMailFailure } : {}),
          ...(deps.onCapReached ? { onCapReached: deps.onCapReached } : {}),
        },
        { email, source, dailyCap: settings.dailyCap, mailsPerHour: settings.mailsPerHour },
      );
    },

    async verify({ email: raw, code, clinicName, country, source, correlationId }): Promise<SignupVerify> {
      // the country is checked again: the code proves only that the person controls the address
      if (!offered.has(country)) return { status: 'not_offered' };
      const name = cleanClinicName(clinicName);
      let email: string;
      try {
        email = normalizeEmail(raw);
      } catch (e) {
        if (e instanceof InvalidEmail) return { status: 'refused' };
        throw e;
      }
      const claim = await claimSignupCode(
        { db, clock, keys, ...(deps.onCapReached ? { onCapReached: deps.onCapReached } : {}) },
        { email, code, source, dailyCap: settings.dailyCap },
      );
      if (claim.status !== 'claimed') return claim;
      try {
        await provisionTenantForEmailAdmin(
          db,
          keys,
          {
            tenant: {
              tenantId: claim.tenantId,
              name,
              countryCode: country,
              locations: [{ name, countryCode: country }],
            },
            adminEmail: email,
            by: { operator: 'self_serve', ticket: claim.challengeId, correlationId },
          },
          clock,
        );
      } catch (e) {
        deps.onProvisionFailure?.(claim.tenantId, e);
        throw e;
      }
      const identityId = await identityIdByEmail(db, keys, email);
      if (!identityId) throw new Error('the signup admin has no identity after provisioning');
      return { status: 'verified', tenantId: claim.tenantId, identityId };
    },
  };
}
