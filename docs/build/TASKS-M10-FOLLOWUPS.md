# Tasks — M10 follow-ups (after the M10 release, before M11)

Status: APPROVED 2026-12-21 by the owner (AskUserQuestion, recommended option). **Not part of M10's exit**: M10 closed
and was released with these named as gaps (`docs/status/M10-CLOSE.md` section 9). They are done one task per branch,
in this order, BEFORE M11 starts; M10-18 first because it exposes patient data.
Owner decision 2026-12-21 (AskUserQuestion, recommended option): release M9 and M10 to `prod` now (nothing is
deployed, no clinic is affected) and fix these five mediums as small tasks BEFORE M11 starts, patient data first.
Source: `.orchestration/M10-close-3/review.md` (M1-M5) and `docs/status/M10-CLOSE.md` section 8 items 8 and 9.

## M10-18 Custom fields created in Settings choose their visibility tier (review 3, M2)
Status: done 2026-12-21 (Claude Code), branch `m10-18-custom-field-tier` · Depends on: none · Migration: no (expected) · Decisions: PADR-040, 093
`custom-fields.tsx:111` starts at `cls='normal'` and always sends it, so a field like "Allergies" made in Settings
is shown to Marketing and goes into exports; the tenant's default classification (M10-06, PADR-093) is never used.
- [x] A new free-text field takes the tenant's default tier unless the admin picks another; the form shows the choice.
  Built: the Add sheet starts with no tier chosen, shows the workspace default for a text field (`GET
  /v1/custom-field-settings`) and Normal for other types, and sends `classification` only when the admin picks one, so
  the server's one rule (`resolveNewFieldClassification`, `src/platform/fields/index.ts`) decides. Evidence:
  `apps/web/tests/settings-custom-fields.spec.ts` "an untouched tier is left to the server ... (M10-18)": on a
  health-default workspace the sheet shows Health and the request has no `classification`; it fails on the old form
  (checked by putting the old file back). The server side was already proven: `test/field-settings-api.test.ts` (a
  text field with no classification on a health-default tenant is health; 403 without `health_data.view`).
- [x] A test proves a role without the health tier does not receive the field's value (API, not only the screen).
  Already proven, re-run green: `test/contact-api.test.ts:271` (a `health_data.view` custom field is left out for a
  viewer without the permission, and a write to it is 403).
Tests run (owner rule: by what changed): the whole `settings-custom-fields.spec.ts` (15 of 15), the two API files above
(7 of 7 matching cases).
Review: `ui-reviewer` APPROVE, no high or medium. Low 2 fixed (the query key names what it caches). Open lows, named:
while the default is still loading or failed, a text field shows Normal although the server may store Health (the safe
direction); an admin without `health_data.view` on a health-default workspace gets the generic permission message.

## M10-19 Sign-in policy screen (review 3, M1; M10-08 criterion 1)
Status: done 2026-12-21 (Claude Code), branch `m10-19-sign-in-policy-screen` · Depends on: none · Migration: no · Decisions: PADR-095
PADR-095 says the admin tightens the sign-in policy "in the product"; no screen does it, and the web app breaks when
the policy is tightened.
- [x] A tenant admin changes the sign-in policy on a Settings screen; staff then sign in under the new policy.
  Built: Settings > Account > Sign-in policy (`sign_in_policy.manage`): four choices, a tighter one asks first and
  says it applies to your own session now. When the policy holds a session, one "Confirm it's you" dialog (app shell)
  verifies with an authenticator code or a passkey and the screens read again; it offers Sign out and links to
  Second factor for someone with none set up. `second_factor_required` has its own words everywhere and is no longer
  shown as "not permitted". The server's enforcement is unchanged (M10-04b, already tested in the backend suite).
  Evidence: `apps/web/tests/settings-sign-in-policy.spec.ts` (the admin's choice sends exactly
  `{"required_methods":["totp","passkey"]}` with CSRF and Idempotency-Key; not-permitted state; a held session sees
  the dialog, a code verify POSTs `/v1/me/second-factor/verify` and the screen loads; axe on the screen and the
  dialog), `src/api/client.test.ts` (a held read raises the hold, an answered read ends it, a held write does not),
  `src/records/sign-in-policy.test.ts`. Runs (owner rule: by what changed): the new spec plus operator access 14/14;
  `src/api` + `src/records` unit tests 140/140.
  Review: `ui-reviewer` CHANGES (1 medium: a late or polling read could keep the dialog open after a verify), fixed;
  open lows, named: a verify made on the Second factor screen does not re-read the shell's failed reads (they read
  again when the person moves on); the wrong-method message has no test (wording).

## M10-20 Clinic admin template can give roles to the people it invites (review 3, M3)
Status: todo · Depends on: none · Migration: no · Decisions: PADR-007 (template matrix change, owner-approved here)
- [ ] The Clinic admin template carries `roles.manage`; its invitees get roles. Existing tenants are topped up (M10-12 path).

## M10-21 Doctor template has audited emergency access (review 3, M4)
Status: todo · Depends on: none · Migration: no · Decisions: PADR-033, 007
- [ ] The Doctor template carries `break_glass.use`, and a route can grant or remove it per role; every use stays audited.

## M10-22 Grant permissions to a service client (review 3, M5)
Status: todo · Depends on: none · Migration: no (expected) · Decisions: PADR-044, 092
- [ ] A tenant admin grants and removes permissions on a service client; a client without a grant gets 403.

Low, named (no task yet): sending invites has no rate limit (`src/platform/http/routes/invites.ts`), so one account
can send unlimited mail through the clinic's SMTP account. Fold into M10-20 or M11's usage limits.
