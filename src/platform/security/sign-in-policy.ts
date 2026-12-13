// The tenant's sign-in policy (M10-04b, PADR-091 Future Migration Path 1, PADR-071 Decisions 5/6): which methods a
// tenant-admin identity must have verified on its session. Stored in platform.tenant_sign_in_policy, one row per tenant;
// no row reads as ['email_otp'] (the behaviour before M10-04b). Read under the tenant's row level security, so one
// tenant's policy never touches another's requests.
//
// Allowed lists: ['email_otp'] alone ("no extra factor"), or a stronger-only list. A list mixing email_otp with a stronger
// method is refused: the e-mail code alone would satisfy it, so it would silently mean less than it says. Until passkeys
// exist (M10-04c), any list naming 'passkey' is refused too: nothing can verify a passkey yet, so ['passkey'] would lock
// every tenant admin out (the table's CHECK already allows 'passkey', for when M10-04c lands). So today only ['email_otp']
// and ['totp'] are accepted. Error codes carry field codes only, never the sent value.
import type { Clock } from '../clock/index.ts';
import type { Tx } from '../db/index.ts';
import type { FieldError } from './ip-allowlist.ts';

export const SIGN_IN_METHODS = ['email_otp', 'totp', 'passkey'] as const;
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];
export const DEFAULT_REQUIRED_METHODS: readonly SignInMethod[] = Object.freeze(['email_otp']);
/** Methods a tenant may not require yet because nothing can verify them (passkeys arrive with M10-04c). */
const NOT_YET_VERIFIABLE: readonly SignInMethod[] = Object.freeze(['passkey']);

export class SignInPolicyValidationError extends Error {
  readonly errors: FieldError[];
  constructor(errors: FieldError[]) {
    super(`invalid sign-in policy: ${errors.map((e) => `${e.field}:${e.code}`).join(', ')}`);
    this.errors = errors;
  }
}

const isMethod = (v: unknown): v is SignInMethod =>
  typeof v === 'string' && (SIGN_IN_METHODS as readonly string[]).includes(v);

/** Checks a requested list; throws field codes (never the value) when it is not one of the accepted shapes. */
export function validateRequiredMethods(value: unknown): SignInMethod[] {
  const field = 'required_methods';
  if (!Array.isArray(value)) throw new SignInPolicyValidationError([{ field, code: 'type' }]);
  if (value.length === 0) throw new SignInPolicyValidationError([{ field, code: 'empty' }]);
  if (!value.every(isMethod)) throw new SignInPolicyValidationError([{ field, code: 'unknown_method' }]);
  if (new Set(value).size !== value.length)
    throw new SignInPolicyValidationError([{ field, code: 'duplicate' }]);
  if (value.includes('email_otp') && value.length > 1)
    throw new SignInPolicyValidationError([{ field, code: 'email_otp_mixed' }]);
  if (value.some((m) => NOT_YET_VERIFIABLE.includes(m)))
    throw new SignInPolicyValidationError([{ field, code: 'method_not_available' }]);
  return [...value];
}

/** The current tenant's required methods; ['email_otp'] when it never set any. */
export async function readRequiredMethods(tx: Tx): Promise<SignInMethod[]> {
  const row = await tx
    .selectFrom('platform.tenant_sign_in_policy')
    .select('required_methods')
    .executeTakeFirst();
  return row ? row.required_methods.filter(isMethod) : [...DEFAULT_REQUIRED_METHODS];
}

/** Stores the current tenant's required methods (validated by the caller), with who changed it and when. */
export async function writeRequiredMethods(
  tx: Tx,
  methods: SignInMethod[],
  membershipId: string | null,
  clock: Clock,
): Promise<void> {
  const now = clock.now();
  await tx
    .insertInto('platform.tenant_sign_in_policy')
    .values({ required_methods: methods, updated_at: now, updated_by_membership_id: membershipId })
    .onConflict((oc) =>
      oc.column('tenant_id').doUpdateSet({
        required_methods: methods,
        updated_at: now,
        updated_by_membership_id: membershipId,
      }),
    )
    .execute();
}

/**
 * Whether a session satisfies the policy: the required list and the session's verified methods share a value. The
 * verified methods are always 'email_otp' (every session signed in with the e-mail code) plus the kind of the
 * second-factor stamp on THIS session, when it has one.
 */
export function policySatisfied(required: readonly string[], stampKind: string | null): boolean {
  const verified = new Set<string>(['email_otp']);
  if (stampKind) verified.add(stampKind);
  return required.some((m) => verified.has(m));
}
