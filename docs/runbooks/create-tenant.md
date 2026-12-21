# Runbook: create a new tenant (clinic) with its first admin (M10-13a, PADR-021, PADR-071, PADR-095)

A new clinic gets its tenant from one operator command, `npm run ops:create-tenant`. It makes the tenant and its
Locations, adds the first admin by e-mail address, gives that admin "Tenant admin", creates the six role templates and
the starter workflows, and writes one audit row in the new tenant. The admin then signs in with an e-mailed code and
invites the rest of the staff from the Team screen. Nothing here needs hand-written SQL.

## 1. Who may ask

- The clinic's owner or the sales/onboarding lead, through a support ticket (`OPS-1234`) that holds the signed order.
- You need: the tenant name (the clinic group's name), its country (a two-letter code with a country pack, today `AE`
  or `IN`), the name of each Location (branch), and the first admin's sign-in e-mail address.

## 2. Checks before you run anything

- Confirm the admin address with the clinic on the contact in the order, never on an address the ticket alone supplies.
  That person will hold every right in the tenant.
- Look in the **operations register** (the ops team's own list of clinics, kept outside the product): if the clinic
  already has a row, do not make a second tenant; use the existing tenant id.
- Run on an operations host with the **same `CRM_DB_*` settings and the same `CRM_IDENTITY_HMAC_KEY` and
  `CRM_IDENTITY_ENCRYPTION_KEY` as the API** that serves the clinic. With other keys or another database the admin's
  address is stored under keys the API cannot read, and the admin can **never sign in**. The tool refuses to run
  without the keys (exit 2), but it cannot tell that they are the wrong ones.

## 3. The dry run, then the real run

```
npm run ops:create-tenant -- --operator <your handle> --ticket <OPS-1234> --name "<tenant name>" --country AE \
  --location "<Location 1>" --location "<Location 2>"
```

Then type the admin's e-mail address as one line and press Enter (or pipe it in). The address is never a flag (flags
show in the process list and the shell history) and the tool never prints it.

- Without `--yes` this is a **dry run**: it checks every value (handle and ticket are short codes, the country has a
  pack, at least one Location, one plain address, the identity keys are set) and says what it would make. Nothing
  changes.
- When the dry run is clean, run the same command with `--yes` and type the address again. It prints ids only: the
  tenant id, each Location id, the admin's Membership id and the correlation id of the audit row.
- The sign-in policy is left at its default, e-mail code only (PADR-095). The tool writes no policy row.

Exit codes: 0 done (or a clean dry run); 2 refused, nothing changed (the message says which value); 3 INCOMPLETE, the
tenant exists but a later step failed (the tenant id and a short cause code are printed); 4 FAILED before any tenant was
made, nothing changed (a short cause code is printed: check the database settings and run again).

## 4. When a run stops half way: --resume

After exit 3, run exactly the command it prints, with the same admin address on stdin:

```
npm run ops:create-tenant -- --operator <your handle> --ticket <OPS-1234> --resume <tenant id> --yes
```

It runs the admin steps again (the admin by e-mail, "Tenant admin", the role templates, the starters); each is safe to
repeat and an existing role or template is never touched. It makes no second tenant. Run it without `--yes` first to
check that it would be accepted.

`--resume` is refused (exit 2, nothing changed; the reason code is printed) when:
- `not_resumable`: the tenant was not made by this tool (it has no `tenant.provisioned` audit row), or the id is not a
  tenant;
- `already_finished`: the tenant already has an active Tenant admin (its provisioning finished): add people through
  invites instead;
- `tenant_in_use`: the tenant has any active staff member other than the address you typed (if that address has never
  signed in anywhere, every active staff member counts). Someone already runs the tenant: escalate on the ticket, never
  work around it;
- `membership_not_active`: the address was removed from that tenant (or is not a staff member there): `--resume` never
  brings a person back. The rule is checked again in the same transaction that adds the admin, so a person removed
  while the command runs is refused too and nothing is granted.

## 5. Record it

- Add a row to the operations register: clinic name, tenant id, date created, ticket. Other runbooks (for example
  `second-factor-lost.md`) find the tenant id there; no screen shows it.
- Paste the tool's output (ids only) into the ticket.
- The new tenant's audit log holds `tenant.provisioned` with your handle, the ticket and the Location ids (and
  `tenant.provision_resumed` for each resume). No name and no address.

## 6. What the admin does next

- Signs in at the staff web app with their e-mail address and the code that is e-mailed to them.
- Reviews the role templates and invites the staff from the Team screen (each invite is e-mailed; roles and places are
  set on the Team screen).
- Enrols a second factor (an authenticator app) under their own account before approving any operator access request:
  approving operator access needs a fresh second factor on the same session. The clinic may later require a second
  factor for everyone through the sign-in policy.
