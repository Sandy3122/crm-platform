# Runbook: a staff member lost their second factor (PADR-023, PADR-091, M10-04, M10-14)

A tenant can require a second factor at sign-in (sign-in policy `['totp']`, or passkeys). A person who loses their only
authenticator app or passkey (a lost, broken or reset phone) is then locked out: a new e-mail sign-in answers
`second_factor_required` (403), and enrolling a new app needs the factor that is gone. No tenant admin can fix this
from the CRM. This runbook resets the person's second factor, so they sign in with their e-mail code and enrol a new
one. Nothing here needs hand-written SQL.

## 1. Who may ask

- The person themselves, or an admin of a tenant they belong to, through a support ticket (`OPS-1234`).
- You need two things: the clinic's **tenant id** (a uuid) and the person's **sign-in e-mail address**.
  - The tenant id is in the clinic's row of the **operations register**: the ops team's own list of clinics (clinic
    name, tenant id, date created, ticket), kept outside the product. Each row is written when the clinic is created
    with `npm run ops:create-tenant`, which prints the tenant id (M10-13a; that tool prints ids only). No screen
    shows a tenant id, so never guess it from a name; if the register has no row for the clinic, stop and escalate.
  - The address is the one the person signs in with. You type it into the reset command's standard input (step 4),
    never as a flag and never into the ticket's free text beyond what the person already wrote.

## 2. Verify who is asking

A second factor exists to stop exactly the caller who would ask you to remove it. A ticket, an e-mail or a phone call
is not enough on its own: all three can be faked by someone who has only stolen the person's e-mail.

- Call back the person (or the tenant admin) on the contact on file in the provisioning records, never on a number or
  address the ticket itself supplies.
- A second operator confirms the tenant id, the address and the request before anyone runs the reset.

## 3. One-time setup: your operator identity

The reset runs as an operator identity of an issuer listed in `CRM_OPERATOR_ISSUERS` (the API refuses to start in
production without a valid value). Each operator creates theirs once, on an operations host with the API's database
settings and `CRM_OPERATOR_ISSUERS` in the environment:

```
npm run ops:create-operator-identity -- --issuer <https issuer from CRM_OPERATOR_ISSUERS> --handle <your handle> --ticket <OPS-1234> --reason second_factor_lost
```

- `--handle` is your operator handle: a lower-case code of 2 to 32 characters (for example `ops-01`), or your
  identity-provider subject (a uuid). An e-mail address, a space or capitals are refused. A lower-case name would
  pass the check, so avoid it: use a code like `ops-01` (the identity row must hold no personal data).
- The operator issuers in `CRM_OPERATOR_ISSUERS` are for platform operators only: never use one of them for staff
  sign-in, or a staff identity would count as an operator.
- Database access is what lets someone mint an operator identity: anyone with the API's database settings on an
  operations host can run this tool. Keep those hosts and settings to the operators on duty.
- It prints `id`, `issuer`, `handle` and `created_at`. **Paste that output into the ticket**: it is the record of the
  creation (the tool writes no log). The `id` is your `--operator` below.
- It creates no Membership and touches no tenant. Running it again is safe: same id, "already existed", nothing changed.
- Exit 2 means refused and nothing stored: the issuer is not listed (the e-mail sign-in issuer never is), a value is
  malformed, or `CRM_OPERATOR_ISSUERS` is not set.

### Operators of the operator console (M17-03, PADR-102 point 12)

An active operator of the operator console (`apps/ops`, issuer `crm-ops`) needs no identity from this step: their
`--operator` is the crm-ops identity id of their operator account, and the reset (and `tools/ops/request-operator-access.ts`) accepts
it while that account is **active**, also when `CRM_OPERATOR_ISSUERS` is not set. An invited or disabled operator, or a
crm-ops identity without an operator account, is refused and nothing changes.

The console's own sign-in is limited per address and internet address (5 code requests and 10 wrong codes in 15 minutes
from one place; 50 requests and 100 wrong codes for one address from everywhere; 20 requests, 30 wrong e-mail codes and
30 wrong app codes per internet address). The per-internet-address budget of the API is on for the console address too.
If an owner of the console loses their app, another active operator (or an operator of an issuer in
`CRM_OPERATOR_ISSUERS`) resets it with this runbook (`--target` = the locked operator's crm-ops identity id); the reset
ends that operator's console sessions and the next sign-in enrols a new app. `npm run ops:create-first-owner` is only for
an empty console: it refuses once any owner exists, disabled ones included. Keep at least two active owners, so one can
always reset the other. A lockout by the sign-in limits ends by itself after 15 minutes.

Break glass, when no other operator can do it (for example the only owner lost their app): on an operations host with
the API's database settings and identity keys, after step 2 (verify who asks, a second person confirms),

```
npm run ops:reset-operator-factor -- --reason lost_phone --ticket <OPS-1234>        # dry run: says what it would do
npm run ops:reset-operator-factor -- --reason lost_phone --ticket <OPS-1234> --yes  # does it
```

and type the operator's address as one line on stdin (never a flag; it is never printed). It revokes that operator's app,
ends their console sessions and writes `operator.factor_reset_break_glass` to the console's activity log; the next sign-in
sets up a new app. An unknown address and a disabled operator get the same refusal (exit 2) and nothing changes. Paste the
output into the ticket.

## 4. Run the reset

```
npm run ops:reset-second-factor -- --tenant <tenant uuid> --operator <your operator id> --ticket <OPS-1234> --reason lost_device
```

Then type the person's sign-in e-mail address as one line and press Enter (or pipe it in). The address is never a flag
(flags show in the process list and the shell history) and the tool never prints it.

- The address must belong to an **active staff member of that tenant**. Otherwise (unknown address, a member of another
  tenant only, a removed member) the tool exits 2 with "no active staff member of that tenant signs in with that
  address: nothing changed". Check the tenant id and the spelling with the caller; never try other tenants at random.
- If you already have the person's identity id (a uuid), `--target <identity uuid>` works instead of `--tenant` and the
  address. Give one or the other, never both.

- It revokes every second-factor credential of the person (kept, never deleted), ends their live sessions in every
  tenant they belong to, and e-mails them a notice when a mail sender is configured. Until the SMTP sender lands
  (M10-13a-mail) production has none, so the tool prints "No notice was e-mailed": tell the person on the ticket.
- It prints the correlation id of the audit rows: put it in the ticket.
- Exit 0: done. Exit 2: refused, nothing changed (no active staff member with that address in that tenant, yourself as
  target, an operator not on the allow-list, `CRM_OPERATOR_ISSUERS is not set`, a bad ticket or reason, an unknown flag). Exit 3: INCOMPLETE, some tenants failed and are named;
  run the same command again, it is safe to repeat.

## 5. What the audit shows

In each tenant the person belongs to, one audit row `second_factor.reset_by_operator` with your operator id, the ticket,
the reason and the correlation id. No name and no e-mail address. The creation of your operator identity is the
`iam.identity` row (id, issuer, handle, created_at) plus the output you pasted into the ticket.

## 6. Verify and tell the person

- The person signs in again with their e-mail code. They are asked to enrol a new authenticator app (or passkey),
  confirm it, and are let in.
- Tell them, in plain words, that their old second factor was removed on their request (give the ticket reference and
  the time) and that they must enrol a new one now. If they did not ask for this, treat it as a security incident.
