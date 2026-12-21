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
Status: done 2026-12-21 (Claude Code), branch `m10-20-clinic-admin-roles` · Depends on: none · Migration: no ·
Decisions: PADR-007, 040, **PADR-096** (new, accepted by the owner 2026-12-21)
Owner decisions 2026-12-21 (AskUserQuestion, recommended options; they replace the HANDOFF note "roles.manage for new
clinics only"): (1) the Clinic admin can give Manager, Front desk, Call centre and Clinic admin, so it also holds
`forms.submit` (the escalation rule: nobody gives more than they hold); Doctor (clinical data), Marketing
(integrations, workflows) and Tenant admin stay out of its reach. (2) Existing workspaces get the additions only
through the one-time operator command (`tools/ops/backfill-role-templates.ts`), not the hourly worker (M10-12 path),
which would also widen a hand-made role of that name and re-add what an admin took away. (3) The invite rate limit
(review 3 L1) is folded in. (4) After the isolation audit (M1: `roles.manage` also let a Clinic admin switch the
sensitive tier on for Marketing, off for doctors, and revoke break-glass): split. New permission `roles.assign`
(PADR-096): read roles, give and take them under the escalation rule; admin-tier for the sign-in policy. The Clinic
admin template holds `roles.assign`, not `roles.manage`; field visibility, break-glass revoke and the last-admin guard
stay `roles.manage`.
- [x] The Clinic admin template gives its invitees roles; existing tenants are topped up by the operator command.
  Built: `src/platform/policy/catalogue.ts` (`roles.assign`, `ROLE_ASSIGN_PERMISSIONS`, admin-tier),
  `roles.ts` (`assignDenial` accepts either), `routes/members.ts` (`requireRoleAssign` on GET /v1/roles and role
  changes), `role-templates.ts` (Clinic admin: `roles.assign`, `forms.submit`; `TEMPLATE_TOP_UPS` and
  `hasEarlierTemplateShape`: only a role with the template's earlier shape is topped up, others are reported as
  differing), the backfill command (dry run lists holders, differing roles and a sign-in-policy note).
  Evidence: `test/clinic-admin-roles.test.ts` (a Clinic admin session with no other grant invites and gives Front desk,
  Call centre, Manager and Clinic admin over HTTP; Doctor, Marketing and Tenant admin refused 403, unchanged, the
  denial audited; it reads the roles but changing field visibility is 403; dry run writes nothing, the run adds exactly
  the two, never what the clinic took away, audited with codes and counts, second run a no-op, tenant B untouched;
  hand-made, narrowed, lost-one and system-named roles untouched; provisioning never tops up), `role-templates.test.ts`
  (matrix; `roles.manage` on no template, `roles.assign` only on Clinic admin), `http-sign-in-second-factor.test.ts`
  (`roles.assign` alone is held by the sign-in policy); a Tenant admin gives and takes away the Clinic admin role.
  Mutation checks: each of these breaks fails a named test: no right to give roles on the template (before and after
  the split), no `forms.submit` on Clinic admin, no top-up, no shape check, no `is_system` filter, escalation
  rule ignoring `roles.assign`, field visibility opened to `roles.assign` in both layers, the old cleanup age, no
  invite limiter.
- [x] Invites are limited per hour per admin and per workspace (429 with Retry-After). Built: `RateLimiter.invite`
  (hourly pinned buckets, defaults 30 and 100, `CRM_RATE_INVITES_PER_ADMIN_PER_HOUR` / `_PER_TENANT_PER_HOUR`),
  spent after the `members.manage` check. Evidence: `test/clinic-admin-roles.test.ts` (third invite from one admin 429
  with Retry-After; the tenant cap holds across admins; another tenant unaffected; an hour later it works; a caller
  without `members.manage` gets 403 and spends nothing; a spent bucket survives the pinned-map cleanup).
  Known by design: a refused e-mail (400) spends a token; buckets are per API copy, in memory.
Review: `isolation-auditor` round 1 MERGE AFTER FIXES (M1 side powers of `roles.manage` -> owner chose the split,
PADR-096; M2 top-up could widen a hand-made role -> shape check; M3 test gaps -> tests added). Round 2: all three
closed, SAFE TO MERGE; its lows: N1 (a Tenant admin needs `roles.assign` before it can give a topped-up Clinic admin)
-> PADR-096 text, a command note and a test; N2 the dry run's holder count includes ended assignments (display
only, left); N3 no test that `roles.assign` gets 404 on break-glass revoke (that code did not change, left). Web
comments in `team.tsx`, `team-invite.tsx`, `records/roles.ts`, `roles.tsx` still name `roles.manage` only (wording).
Gates: `npm run ci` (see the PR); the two earlier local failures were test-database contention from checks run at the
same time, both green alone.

## M10-21 Doctor template has audited emergency access (review 3, M4)
Status: done (Claude Code, 2026-12-21) · Depends on: none · Migration: no · Decisions: PADR-033, 007, 040
- [x] The Doctor template carries `break_glass.use`, and a route can grant or remove it per role; every use stays audited.
  Evidence: `src/platform/policy/role-templates.ts` (Doctor holds it; `TEMPLATE_TOP_UPS` lets the operator backfill add
  it to older tenants); `POST /v1/roles/{id}/field-visibility` takes `break_glass.use` (`ROLE_SWITCH_PERMISSIONS`,
  `roles.manage`, the escalation rule and its mirror, audited `role_permission.changed`); Settings > Field visibility
  shows an "Emergency access" column. Tests: `test/role-break-glass-switch.test.ts` (template, switch off and on with
  its audit rows, refusal audited, backfill top-up and its role history, never re-adds a switched-off permission, a
  hand-made role untouched); `test/break-glass-api.test.ts` (a treating-scope holder and a Location-scope holder open
  one; taking it away closes it); use stays audited by the unchanged M2-09 path.

Owner decision (2026-12-21): `break_glass.use` counts in ANY scope (treating, Location or tenant): the Doctor role is
usually given at the treating scope (PADR-033 names break-glass as the answer to exactly that doctor's lag case), and
the grant itself is narrow (one Contact, at most four hours, a reason, an alert, every read audited). Before, only a
tenant-wide grant counted, so such a doctor was refused. One check: `holdsBreakGlass` in `src/platform/policy/break-glass.ts`.

Mutation checks (each broke a named test, code restored): the route not accepting break_glass.use; the Doctor template
without it; `holdsBreakGlass` back to tenant-wide only (2 tests); the top-up ignoring a hand switch; the shape check
accepting extra permissions.

Reviews: isolation-auditor round 1 MERGE AFTER FIXES (H1 scope, H2 top-up undoing a hand switch, M1 hand-made role with
extras, lows L1-L5); H1, H2, M1, L4, L5 fixed. Round 2: those confirmed; new N1 (a Location doctor's emergency read hid the
health and clinical fields of a patient at another Location) fixed with `breakGlassGrants` (the three tiers count in any
scope for that one record; write permissions stay where they were), tested and mutation-checked. ui-reviewer SHIP AFTER FIXES (M1 test data showed Tenant admin without
it): fixed; L4 (say that taking it away ends access in use) done.
Known lows, left: L1 only an admin who holds `break_glass.use` (in practice the Tenant admin) can take the Doctor role
away from someone (the escalation mirror, intended); L2 an owner-dentist who holds the Doctor role cannot switch it for
that role (PADR-040 self-change rule, the screen says so); L3 giving the permission back within a grant's end time (at
most four hours) makes that grant work again; the screen's "1 people" badge has no plural (older, both role screens).

## M10-22 Grant permissions to a service client (review 3, M5)
Status: done (Claude Code, 2026-12-21) · Depends on: none · Migration: no · Decisions: PADR-044, 092, 040
- [x] A tenant admin grants and removes permissions on a service client; a client without a grant gets 403.
  Evidence: `PUT /v1/service-clients/{id}/grants` (`src/platform/http/routes/service-clients.ts`; contract in
  `api/openapi.yaml`): the complete new set of roles, tenant or Location scope; `service_clients.manage` and
  `roles.manage` or `roles.assign`, a Membership caller and a fresh second factor; the escalation rule and its mirror
  (audited denials); audited `service_client.roles_changed` (ids and codes only). Tests: `test/service-client-grants.test.ts`
  (a client without a role gets 403 on `GET /v1/locations`, 200 after the grant at its next request, 403 again after an
  empty set; Location scope; each refused caller; escalation and mirror; admin roles refused; treating scope refused; a
  disabled client only loses roles; another tenant's client, role and Location are the same 404).

Owner decision (2026-12-21): a service client never gets the locked Tenant admin role or a role holding an admin-tier
permission, `members.manage` or `security.manage` (`CLIENT_FORBIDDEN_PERMISSIONS`; 400 `admin_role`): a client is a key,
not a person, it cannot answer the sign-in policy's second factor, and a leaked key must not carry admin powers. The
guard is at assignment; permissions are not filtered when a client's grants load (an existing test lets a client read
the sign-in policy). Optional hardening for later: also drop those permissions at load time for service clients.

Mutation checks (each broke a named test, code restored): no admin-role check; no step-up; no mirror check; no
disabled check. The route's own roles.manage/roles.assign check is backed by the same check in `replaceAssignments`
(two layers), so removing only the route's check is not visible from outside.

Review: isolation-auditor SAFE TO MERGE (no high or medium). Lows done in this task: LOW-1 a test pins that neither
the role switch nor a template top-up can add a forbidden permission to a role a client may hold (mutation-checked);
LOW-2 the scope is switched explicitly, never tenant-wide by default; LOW-3 the Location test shows the client sees
only its Location, a `roles.assign`-only admin succeeds, and the 404s are compared whole. Owner note from the review:
`retention.manage`, `integrations.manage`, `export.run`, `locations.manage` and `workflows.publish` stay grantable to a
client; add any of them to `CLIENT_FORBIDDEN_PERMISSIONS` if the owner counts them as admin.

Low, named: sending invites had no rate limit (`src/platform/http/routes/invites.ts`). Folded into M10-20 (owner
2026-12-21).
